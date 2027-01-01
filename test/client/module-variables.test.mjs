import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isolatedHome } from '../fixtures/host-harness.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createVariablesDraft, readVariablesDraft, retryModuleVariablesPublication, saveModuleVariables, saveVariableRows, variableRow, variablesDirty } from '../../src/client/data/module-variables.ts'
import { PROMPT_TOOL_DICTS } from '../../src/client/locales.ts'
import { isModuleSettingsCard, layerCards, moduleSettingsLayers } from '../../src/client/data/layer-cards.ts'
import { createWorkspaceDrafts } from '../../src/client/data/workspace-drafts.ts'
import { createRuleEditor, getRulesDraft } from '../../src/client/data/rule-drafts.ts'
import { createSerialTaskQueue } from '../../src/client/data/save-queue.ts'

const t = key => PROMPT_TOOL_DICTS.en[key]

const baseline = (scope = 'module') => ({ scope, variables: { name: 'before' }, enabled: true, revisions: { global: 'global-1', module: 'module-1', settings: 'settings-1' } })
const result = (variables = { name: 'sent' }, extra = {}) => ({ ok: true, value: { module: variables, global: { common: 'GLOBAL' }, effective: { common: 'GLOBAL', ...variables }, enabled: false,
  revisions: { global: 'global-2', module: 'module-2', settings: 'settings-2' }, ...extra } })

test('变量 bridge 只携带所写集合的 CAS，不把无关状态指纹升级', async () => {
  const calls = []
  const request = async body => { calls.push(body); return result() }
  const values = await saveModuleVariables('module-a', baseline(), { variables: { name: 'sent', empty: '', '': 'draft row' }, enabled: true }, request, t)
  assert.deepEqual(calls[0], { scope: 'module', moduleId: 'module-a', expectedRevisions: { module: 'module-1' }, variables: { name: 'sent', empty: '' } })
  assert.deepEqual(values.baseline, { scope: 'module', variables: { name: 'sent', empty: '' }, enabled: true,
    revisions: { global: 'global-1', settings: 'settings-1', module: 'module-2' } })
  const enabled = await saveModuleVariables('module-a', values.baseline, { variables: values.baseline.variables, enabled: false }, request, t)
  assert.deepEqual(calls[1], { scope: 'module', moduleId: 'module-a', expectedRevisions: { settings: 'settings-1' }, enabled: false })
  assert.equal(enabled.baseline.revisions.settings, 'settings-2')
  await saveModuleVariables('module-a', baseline('global'), { variables: { shared: '' }, enabled: false }, request, t)
  assert.deepEqual(calls[2], { scope: 'global', moduleId: 'module-a', expectedRevisions: { global: 'global-1' }, variables: { shared: '' } })
  await saveModuleVariables('module-a', enabled.baseline, { variables: enabled.baseline.variables, enabled: false }, request, t)
  assert.equal(calls.length, 3)
})

test('模块变量首次保存后，开关和值可交替写入', async () => {
  const initial = { scope: 'module', variables: {}, enabled: true, revisions: {} }
  const desired = { variables: { name: 'sent' }, enabled: false }
  for (const first of [{ variables: {}, enabled: false }, { ...desired, enabled: true }]) {
    const calls = []
    const request = async body => { calls.push(body); return result(first.variables, { enabled: first.enabled }) }
    const draft = createVariablesDraft('module')
    draft.baseline = initial
    draft.rows = Object.entries(first.variables).map(([name, value]) => variableRow(name, value))
    await saveVariableRows('module-a', draft, draft.rows, first.enabled, request, t)
    assert.deepEqual(draft.inherited, { common: 'GLOBAL' })
    await saveModuleVariables('module-a', draft.baseline, desired, request, t)
    assert.deepEqual(calls[1].expectedRevisions, first.enabled ? { settings: 'settings-2' } : { module: 'module-2' })
  }
})

test('变量 bridge 拒绝保留旧基线；已保存但发布失败只确认请求快照', async () => {
  const before = baseline()
  await assert.rejects(saveModuleVariables('module-a', before, { variables: { name: 'sent' }, enabled: false }, async () => ({ ok: false, code: 'rules-conflict', message: 'changed' }), t), /changed/)
  assert.deepEqual(before, baseline())
  let release
  const pending = new Promise(resolve => { release = resolve })
  const desired = { variables: { name: 'sent' }, enabled: true }
  const saving = saveModuleVariables('module-a', before, desired, async () => pending, t)
  desired.variables.name = 'new typing'
  desired.enabled = false
  release(result({ name: 'sent' }, { persisted: true, publicationError: 'refresh failed' }))
  const saved = await saving
  assert.equal(saved.publicationError, 'refresh failed')
  assert.equal(saved.baseline.publicationPending, true)
  assert.deepEqual(saved.baseline.variables, { name: 'sent' })
  assert.deepEqual(desired, { variables: { name: 'new typing' }, enabled: false }, '在途新输入不会被确认成已保存')
  const calls = []
  let releaseRefresh
  const refreshing = retryModuleVariablesPublication('module-a', saved.baseline, body => { calls.push(body); return new Promise(resolve => { releaseRefresh = resolve }) }, t)
  desired.variables.name = 'typed during refresh'
  releaseRefresh(result({ name: 'sent' }))
  const refreshed = await refreshing
  assert.deepEqual(calls, [{ scope: 'module', moduleId: 'module-a', refreshOnly: true }])
  assert.equal(refreshed.baseline.publicationPending, undefined)
  assert.deepEqual(refreshed.baseline.variables, { name: 'sent' })
  assert.equal(desired.variables.name, 'typed during refresh')
})

test('改名留空或重名保留原键，其他行可保存空串和新值', async () => {
  const original = { first: 'before', second: 'before', empty: 'before', name: 'before' }
  const { moduleRoot } = isolatedHome('pt-row-save-')
  const { restoreModuleRules } = await import('../../src/host/module-slices.ts')
  const { readModuleVariables, editModuleVariables } = await import('../../src/host/module-variables.ts')
  const dir = join(moduleRoot, 'module-a')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'module.yml'), JSON.stringify({ id: 'module-a', variables: original }))
  restoreModuleRules(dir)
  const draft = createVariablesDraft('module')
  const request = async ({ scope, variables, expectedRevisions }) => ({ ok: true, value: variables
    ? editModuleVariables(dir, { scope, values: variables, expectedRevisions }) : readModuleVariables(dir) })
  await readVariablesDraft('module-a', draft, request, t)
  const [first, second, empty, name] = draft.rows
  draft.rows = [{ ...first, name: '', value: 'first draft' }, { ...second, name: 'name' },
    { ...empty, value: '' }, { ...name, value: 'after' }, variableRow('', 'new draft')]
  await saveVariableRows('module-a', draft, draft.rows, draft.enabled, request, t)
  assert.deepEqual(readModuleVariables(dir).module, { first: 'before', second: 'before', empty: '', name: 'after' })
  assert.equal(variablesDirty(draft), true)
  assert.deepEqual(draft.rows.map(row => row.value), ['first draft', 'before', '', 'after', 'new draft'])
})

test('引用同名模块变量按来源读写，来源更新后拒绝旧版本，删除后不回退全局值', async () => {
  const { moduleRoot } = isolatedHome('pt-variable-ref-')
  const { restoreModuleRules, loadModuleDefinition } = await import('../../src/host/module-slices.ts')
  const { createModuleVariableAdapter } = await import('../../src/runtime/module-variable-adapter.ts')
  const { renderTemplate } = await import('../../src/engine/template-frame.ts')
  const refs = [{ kind: 'variable', moduleId: 'a', key: 'x', as: 'first' }, { kind: 'variable', moduleId: 'b', key: 'x', as: 'second' }]
  for (const id of ['a', 'b', 'reader']) {
    const dir = join(moduleRoot, id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'module.yml'), JSON.stringify({ id, variables: { x: id }, resourceRefs: id === 'reader' ? refs : [] }))
    restoreModuleRules(dir)
  }
  const store = createModuleVariableAdapter(moduleRoot)
  const read = () => renderTemplate({ id: 'check', moduleId: 'reader', variableStore: store,
    texts: ['{{module.get::x}}/{{module.get::first}}/{{module.get::second}}/{{global.get::second}}'] })
  store.commit('reader', { scope: 'global', changes: { second: 'fallback' }, expectedRevisions: store.read('reader').revisions })
  assert.equal(read(), 'reader/a/b/fallback')
  const expectedRevisions = store.read('reader').revisions
  const write = () => store.commit('reader', { scope: 'module', changes: { first: 'new' }, expectedRevisions })
  write()
  assert.deepEqual(loadModuleDefinition(join(moduleRoot, 'reader')).variables, { x: 'reader' })
  assert.equal(store.read('a').module.x, 'new')
  assert.throws(write, { status: 409 })
  store.commit('b', { scope: 'module', changes: { x: null }, expectedRevisions: store.read('b').revisions })
  assert.equal(read(), 'reader/new//fallback')
})

test('无运行上下文规则时，共享设置仍可创建变量或编辑单独声明的共享组', () => {
  const variables = declares => {
    const module = { id: 'module-a', declares, facts: { editable: true } }
    return [...moduleSettingsLayers(module)].flatMap(layer => layerCards([module], layer, module.id))
      .filter(card => card.id === 'variables' && isModuleSettingsCard(card, false)).map(card => card.kind)
  }
  assert.deepEqual(variables(['rules']), ['add'])
  assert.deepEqual(variables(['rules', 'variables']), ['asset'])
  assert.deepEqual(variables(['variableGroup']), ['asset'])
})

test('同一模块连续提交变量和规则开关，保留外部版本冲突', async () => {
  const { moduleRoot } = isolatedHome('pt-shared-settings-')
  const { restoreModuleRules } = await import('../../src/host/module-slices.ts')
  const { readModuleVariables, editModuleVariables } = await import('../../src/host/module-variables.ts')
  const { readModuleRules, editModuleRules } = await import('../../src/host/module-rules.ts')
  const id = 'module-a', dir = join(moduleRoot, id)
  mkdirSync(dir, { recursive: true })
  const rule = { id: 'alpha', then: [{ id: 'text', kind: 'inject-text', config: { text: 'test' } }] }
  writeFileSync(join(dir, 'module.yml'), JSON.stringify({ id, modules: ['rule-engine'], variables: {}, rules: [rule] }))
  restoreModuleRules(dir)
  const drafts = createWorkspaceDrafts(), queue = createSerialTaskQueue()
  const variables = createVariablesDraft('module'), rules = getRulesDraft(drafts, id)
  drafts.variables.set(id + ':module', variables)
  const request = async ({ moduleId: _moduleId, ...body }) => ({ ok: true, value: body.expectedRevisions
    ? editModuleVariables(dir, body) : readModuleVariables(dir) })
  const editor = createRuleEditor(id, rules, {
    t, isCurrent: () => true, changed() {}, enqueue: (_, task) => queue.enqueue(task),
    request: async ({ expectedRevisions, edits }) => {
      try {
        const snapshot = edits ? editModuleRules(dir, { edits, expectedRevisions }) : readModuleRules(dir)
        return { ok: true, value: snapshot }
      } catch (error) { return { ok: false, message: error.message, code: error.code } }
    },
  })
  await readVariablesDraft(id, variables, request, t)
  await editor.load()
  const toggle = enabled => queue.enqueue(() => saveVariableRows(id, variables, [], enabled, request, t, rules))
  variables.variableGroup = 'module-b, module-a'
  await toggle(true)
  assert.equal(readModuleVariables(dir).variableGroup, 'module-a,module-b')
  assert.equal(variablesDirty(variables), false)
  const key = rules.entries[0].key
  editor.setEnabled(new Set([key]), false)
  const first = toggle(false)
  const second = editor.submitRule(key)
  await first
  assert.equal(await second, true, rules.error ?? 'rule save')
  assert.equal(readModuleRules(dir).rules[0].enabled, false)
  editor.setEnabled(new Set([key]), true)
  variables.variableGroup = ''
  const [saved] = await Promise.all([editor.submitRule(key), toggle(true)])
  assert.equal(readModuleVariables(dir).variableGroup, undefined)
  assert.equal(saved, true)
  assert.equal(readModuleVariables(dir).enabled, true)
  editModuleVariables(dir, { scope: 'module', expectedRevisions: readModuleVariables(dir).revisions, enabled: false })
  await assert.rejects(toggle(false), { code: 'module-variables-conflict' })
  variables.variableGroup = 'pending'
  const pending = Promise.withResolvers()
  const reload = readVariablesDraft(id, variables, () => pending.promise, t, true)
  variables.variableGroup = 'newer'
  pending.resolve(await request({}))
  await reload
  assert.equal(variables.variableGroup, 'newer')
  await readVariablesDraft(id, variables, request, t, true)
  assert.equal(variables.variableGroup, '')
  assert.equal(variables.enabled, false)
  await toggle(true)
  assert.equal(readModuleVariables(dir).enabled, true)
})

test('不同变量草稿读取互不覆盖，迟到响应保留新读取和未保存空行', async () => {
  const calls = []
  const module = createVariablesDraft('module')
  const global = createVariablesDraft('global')
  const other = createVariablesDraft('module')
  let late
  const pending = readVariablesDraft('module-a', module, body => { calls.push(body); return new Promise(resolve => { late = resolve }) }, t)
  await readVariablesDraft('module-a', module, async body => { calls.push(body); return result({ name: 'sent', empty: '' }) }, t)
  module.rows.push(variableRow())
  await readVariablesDraft('module-a', global, async body => { calls.push(body); return result() }, t)
  late(result({ name: 'STALE' }))
  await pending
  assert.deepEqual(module.rows.map(({ name, value }) => [name, value]), [['name', 'sent'], ['empty', ''], ['', '']])
  assert.deepEqual(global.rows.map(({ name, value }) => [name, value]), [['common', 'GLOBAL']])
  assert.deepEqual(other.rows, [])
  assert.deepEqual(calls.map(body => [body.moduleId, body.scope]), [['module-a', 'module'], ['module-a', 'module'], ['module-a', 'global']])
  await readVariablesDraft('module-a', module, async () => result({ name: 'EXTERNAL' }), t)
  assert.equal(module.rows[0].value, 'sent', '远端新值不覆盖本地未保存草稿')
  assert.equal(module.rows[2].name, '', '新建空白行在后台读取后仍保留')
  const outgoing = []
  const request = async body => { outgoing.push(body); return result(body.variables) }
  await saveVariableRows('module-a', module, module.rows, true, request, t)
  assert.equal(module.rows[2].name, '', '保存开关不删除用户待编辑的空白行')
  assert.equal(outgoing[0].variables, undefined, '只保存开关，空白行不误写也不触发清空变量')
  module.rows[2] = { ...module.rows[2], name: 'created' }
  await saveVariableRows('module-a', module, module.rows, true, request, t)
  assert.deepEqual(outgoing[1].variables, { name: 'sent', empty: '', created: '' }, '命名完成的空字符串变量照常保存')
})
