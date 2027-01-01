import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { idlePublication, fakeReq, fakeRes, handlerTable, isolatedHome } from '../fixtures/host-harness.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createWorkspaceDrafts } from '../../src/client/data/workspace-drafts.ts'
import { bridgeCall } from '../../src/client/data/bridge-client.ts'
import { createRuleEditor, getRulesDraft, invalidateRules, rulesDirty } from '../../src/client/data/rule-drafts.ts'
import { createTemplateRuleWriter } from '../../src/client/data/template-rule-writer.ts'
import { PROMPT_TOOL_DICTS } from '../../src/client/locales.ts'

import { compileRulePlan, getRuleEditorMeta } from '../../src/engine/rule-spec.ts'
import { planRuleBatch, ruleBatchProgress, submitRuleBatch } from '../../src/client/data/rule-batch.ts'
import { acceptPublication } from '../../src/client/data/resource-track.ts'
import { getEngineMeta } from '../../src/engine/schema.ts'
import { scopedRuleMeta } from '../../src/client/data/host-control-policy.ts'
import { actionDraft, conditionFields, injectionStrategies, ruleExecutionPoint } from '../../src/client/data/rule-execution-point.ts'

test('编辑已有规则使用运行时默认值，保留未设的计数下限和继承的注入层', () => {
  const catalog = getRuleEditorMeta()
  const count = catalog.predicates.find(entry => entry.kind === 'count')
  const value = conditionFields(count, { of: 'user-message', max: 1 })
  assert.equal(value.per, 'session')
  assert.equal(value.min, undefined)
  const variable = catalog.predicates.find(entry => entry.kind === 'variable')
  assert.ok(variable.options.op.includes('in'))
  assert.ok(['session', 'runtime'].every(scope => variable.options.scope.includes(scope)))
  const action = { id: 'body', kind: 'inject-text', config: { text: 'body', params: { complete: true } } }
  const rule = { layer: 'system-section' }
  assert.equal(ruleExecutionPoint(action, rule, catalog).lifecycle, 'registration')
  const draft = actionDraft(catalog.actions.find(entry => entry.kind === 'inject-text'), 'draft', rule, catalog)
  assert.equal(ruleExecutionPoint(draft, rule, catalog).channel, 'system-prompt/assemble')
  const engine = getEngineMeta()
  assert.deepEqual(injectionStrategies('system-section', engine, 'static'), ['static'])
  assert.deepEqual(injectionStrategies('system-section', engine, 'placeholder'), ['static', 'placeholder'])
  const edit = { id: 'edit', kind: 'assembly', target: { toolDescriptions: [{ name: 'read', match: 'old', text: 'new' }] } }
  const input = { id: 'test', then: [edit, action], ...rule }
  const [planned] = compileRulePlan([input])
  for (const [index, step] of input.then.entries()) {
    assert.deepEqual(ruleExecutionPoint(step, input, catalog), planned.actions[index].execution)
  }
})

const translate = key => PROMPT_TOOL_DICTS.en[key]
const alpha = { id: 'alpha', enabled: true, group: 'mode', exclusive: true, then: [{ id: 'alpha-text', kind: 'inject-text', config: { id: 'text', text: 'Alpha', layer: 'pre-step', future: { keep: 42 } } }] }
const beta = { id: 'beta', enabled: false, group: 'mode', then: [{ id: 'beta-text', kind: 'inject-text', config: { id: 'other', text: 'Beta', layer: 'pre-step' } }] }
const snapshot = (rules = [alpha, beta], revision = 'baseline') => ({ rules: structuredClone(rules), revisions: { rules: Object.fromEntries(rules.map(rule => [rule.id, revision])), settings: revision, variables: revision } })
function harness(request, enqueue = async (_moduleId, task) => task()) {
  const draft = getRulesDraft(createWorkspaceDrafts(), 'module-a'), calls = []
  let current = true
  const editor = createRuleEditor('module-a', draft, {
    t: translate,
    request: async body => { calls.push(structuredClone(body)); return request(body) },
    enqueue: async (moduleId, task) => { assert.equal(moduleId, 'module-a'); return enqueue(moduleId, task) },
    isCurrent: () => current, changed: () => {},
  })
  return { draft, editor, calls, switchModule: () => { current = false } }
}

test('多模块读取限制并发，切走后跳过队列中的旧目标，失败释放读取名额', async () => {
  const drafts = createWorkspaceDrafts(), gate = Promise.withResolvers()
  let visible = true
  let initial = true
  const calls = []
  const editors = ['first', 'second', 'leaving', 'last'].map(id => createRuleEditor(id, getRulesDraft(drafts, id), {
    t: translate, isCurrent: () => id !== 'leaving' || visible, changed() {},
    request: async () => {
      if (initial) return { ok: true, value: snapshot([alpha], 'old') }
      calls.push(id)
      await gate.promise
      if (id === 'first') throw new Error('read interrupted')
      return { ok: true, value: snapshot() }
    },
  }))
  assert.ok(await editors[2].load())
  initial = false
  const pending = editors.map(editor => editor.load(true))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ['first', 'second'])
  visible = false
  gate.resolve()
  assert.deepEqual(await Promise.all(pending), [false, true, false, true])
  assert.deepEqual(calls, ['first', 'second', 'last'])
  visible = true
  assert.ok(await editors[2].load())
  assert.equal(drafts.rules.get('leaving').revisions.settings, 'baseline')
})

test('单条保存沿用编辑快照，重读校准其他正文，发布重试拒绝过期回执', async t => {
  const { mountSettingsRoutes } = await import('../../src/runtime/settings-bridge.ts')
  const { createBridgeRuntime } = await import('../../src/runtime/bridge-runtime.ts')
  const { restoreModuleRules, loadModuleDefinition } = await import('../../src/host/module-slices.ts')
  const { BRIDGE_ENDPOINTS, SETTINGS_BRIDGE_PREFIX } = await import('../../src/shared/bridge-contract.ts')
  const dir = join(isolatedHome('pt-rule-snapshot-').moduleRoot, 'module-a')
  const rules = ['alpha', 'beta'].map(id => ({ id, then: [{ id: 'message', kind: 'inject-text', config: { text: id } }] }))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'module.yml'), JSON.stringify({ id: 'module-a', modules: [], rules }))
  restoreModuleRules(dir)
  const { handlers, register } = handlerTable()
  const state = createBridgeRuntime({ ...idlePublication, moduleDirectory: () => dir })
  const mount = () => mountSettingsRoutes({ webServer: { register } }, state)
  let unmount = mount()
  t.after(() => unmount())
  const send = async ({ moduleId, ...body }) => {
    const response = fakeRes()
    await handlers.get(SETTINGS_BRIDGE_PREFIX + BRIDGE_ENDPOINTS.rules)(
      fakeReq({ headers: { 'x-module-id': moduleId }, body }), response)
    return JSON.parse(response.body)
  }
  const { draft, editor } = harness(send)
  assert.ok(await editor.load())
  const save = async (index, name) => {
    const { key, value } = draft.entries[index]
    editor.patch(key, { ...value, name })
    assert.ok(await editor.submitRule(key))
  }
  await save(0, 'first')
  await save(1, 'second')
  assert.equal(draft.definitionRevision, loadModuleDefinition(dir).revision)
  writeFileSync(join(dir, 'rules', 'beta.yml'), JSON.stringify({ ...rules[1], name: 'external' }))
  await save(0, 'third')
  const retry = await send({ moduleId: 'module-a', refreshOnly: true, expectedDefinitionRevision: draft.definitionRevision })
  assert.equal(retry.code, 'rules-conflict')
  assert.ok(await editor.load(true))
  assert.deepEqual(draft.saved.map(rule => rule.name), ['third', 'external'])
  assert.equal(draft.definitionRevision, loadModuleDefinition(dir).revision)
  unmount()
  writeFileSync(join(dir, 'rules', 'beta.yml'), JSON.stringify({ ...rules[1], name: 'between mounts' }))
  unmount = mount()
  await save(0, 'after remount')
  assert.equal(draft.definitionRevision, loadModuleDefinition(dir).revision)

  const response = fakeRes()
  await handlers.get(SETTINGS_BRIDGE_PREFIX + BRIDGE_ENDPOINTS.meta)(fakeReq(), response)
  const { ruleEditor } = JSON.parse(response.body).value.meta
  const agent = scopedRuleMeta(ruleEditor, 'agent')
  const processMeta = scopedRuleMeta(ruleEditor, 'process')
  const controls = ['llm/models-updated', 'command/executed', 'tool.call.annotation', 'permission.confirmation.content'].map((capability, index) => {
    assert.ok(!agent.hostControls.some(item => item.capability === capability))
    const { value } = processMeta.hostControls.find(item => item.capability === capability)
    const choice = processMeta.additions.find(entry => entry.name === capability)
    const action = actionDraft(choice, `hook-${index}`, { executionScope: 'process' }, processMeta)
    assert.deepEqual(action, { id: `hook-${index}`, kind: 'host-control', capability, value })
    return action
  })
  const events = ['request-finish-inject', 'tool-settled-inject', 'ptc-dispatch-log-replace', 'ptc-state-lost-inject'].map(kind => {
    const entry = agent.actions.find(item => item.kind === kind)
    const action = actionDraft(entry, kind, {}, agent)
    assert.equal(entry.options.action, undefined)
    assert.ok(!entry.fields.includes('action'))
    assert.deepEqual(action, { id: kind, kind, text: '' })
    return { ...action, text: kind, maxPerTurn: 2 }
  })
  const all = ['admitting', 'autoReview'].map(kind => agent.predicates.find(item => item.kind === kind).example)
  events.push({ id: 'external', kind: 'inject-text', config: { layer: 'subagent-end', params: { action: 'inject-main-external' }, text: 'event' } })
  const prompt = agent.additions.find(item => item.kind === 'auxiliary-prompt')
  const dispatch = agent.additions.find(item => item.kind === 'auxiliary-dispatch')
  events.push({ ...actionDraft(prompt, 'prompt', {}, agent), task: 'review', text: 'first\n  second\n' },
    { ...actionDraft(dispatch, 'send', {}, agent), task: 'review', trigger: 'interval', inputVariable: 'brief', outputVariable: 'result' })
  assert.equal(ruleExecutionPoint(events.at(-1), {}, agent).phase, 'interval')
  editor.add({ id: 'hooks', enabled: false, executionScope: 'process', then: controls })
  editor.add({ id: 'events', enabled: false, if: { all }, then: events })
  assert.ok(await editor.submit())
  assert.ok(await editor.load(true))
  assert.deepEqual(draft.saved.find(item => item.id === 'hooks').then, controls)
  const restored = draft.saved.find(item => item.id === 'events')
  assert.deepEqual(restored.if, { all })
  assert.deepEqual(restored.then, events)
})

test('rules bridge: moving commits the module once, rejects incomplete input and preserves in-flight edits', async () => {
  const branch = { if: { scope: { audience: 'main' } }, then: [alpha.then[0]], else: [beta.then[0]] }
  const middle = { id: 'middle', kind: 'stream-output' }
  const original = { ...alpha, then: [branch, middle, beta.then[0]], else: [alpha.then[0], beta.then[0]] }
  let finish
  let nextSave
  const definitionRevision = 'd'.repeat(64)
  const h = harness(async body => body.edits ? nextSave?.(body) ?? new Promise(resolve => { finish = resolve })
    : { ok: true, value: body.refreshOnly ? snapshot(h.draft.saved, 'published') : snapshot([original, beta]) })
  await h.editor.load()
  const [entry, other] = h.draft.entries, path = entry.key + ':then'
  h.editor.patch(other.key, { ...other.value, name: 'same module' })
  h.draft.fields.set(other.key + ':full', { source: '{}', text: '{', error: 'unfinished' })
  assert.equal(await h.editor.move(entry.key, path, 0, 1), false)
  assert.deepEqual(h.draft.entries[0].value, original)
  assert.equal(h.draft.fields.get(other.key + ':full').text, '{')
  assert.equal(h.calls.length, 1, 'invalid sibling blocks both movement and writing')
  h.draft.fields.delete(other.key + ':full')
  h.editor.setComposing(other.key, true)
  assert.equal(await h.editor.move(entry.key, path, 0, 1), false)
  h.editor.setComposing(other.key, false)
  assert.equal(h.calls.length, 1, 'composition end does not replay movement')
  h.draft.fields.set(path + ':0:then:0:alpha-text:n', { source: '01', text: '01' })
  h.draft.fields.set(entry.key + ':else:0:alpha-text:n', { source: '02', text: '02' })
  const saving = h.editor.move(entry.key, path, 0, 2)
  await Promise.resolve()
  assert.equal(h.calls.length, 2)
  const sent = h.calls[1]
  assert.equal(sent.moduleId, 'module-a')
  assert.deepEqual(sent.expectedRevisions.rules, { alpha: 'baseline', beta: 'baseline' })
  assert.deepEqual(sent.edits[0].rule.then, [beta.then[0], middle, branch])
  assert.equal(sent.edits[0].rule.id, original.id, '主子分支仍属于同一条规则')
  assert.deepEqual(sent.edits[0].rule.then[2].if, { scope: { audience: 'main' } }, '分支受众条件原样保存')
  assert.equal(sent.edits[1].rule.name, 'same module')
  assert.equal(h.draft.fields.has(path + ':0:then:0:alpha-text:n'), false)
  assert.equal(h.draft.fields.has(entry.key + ':else:0:alpha-text:n'), true)
  h.editor.patch(entry.key, { ...h.draft.entries[0].value, name: 'typed while saving' })
  finish({ ok: true, value: { ...snapshot(sent.edits.map(edit => edit.rule), 'saved'), definitionRevision, publicationPending: true, publicationError: 'publish failed' } })
  assert.equal(await saving, false, 'publication failure does not undo a persisted move')
  assert.equal(h.draft.entries[0].value.name, 'typed while saving')
  assert.deepEqual(h.draft.saved[0].then, [beta.then[0], middle, branch])
  assert.equal(h.calls.length, 2, 'one move performs one module write')
  nextSave = () => ({ ok: false, code: 'rules-invalid', message: 'new write rejected' })
  assert.equal(await h.editor.submitRule(entry.key), false)
  assert.equal(h.editor.retryKind, 'save', 'the newer rejection has its own recovery despite the older publication failure')
  assert.equal(h.draft.error, 'new write rejected')
  assert.equal(h.draft.publicationError, 'publish failed')
  h.editor.patch(other.key, { ...h.draft.entries[1].value, name: 'unrelated draft' })
  assert.equal(h.draft.error, 'new write rejected', 'editing a different rule leaves the save failure intact')
  const unsaved = h.draft.entries[0].value
  h.editor.patch(entry.key, h.draft.saved[0])
  assert.equal(h.draft.error, undefined, 'reverting the rejected rule clears its save failure')
  assert.equal(h.draft.publicationError, 'publish failed')
  assert.equal(h.calls.length, 3, 'reverting does not publish the older version')
  h.editor.patch(entry.key, unsaved)
  assert.equal(await h.editor.submitRule(entry.key), false)
  assert.equal(await h.editor.retryPublication(), true)
  assert.deepEqual(h.calls[4], { moduleId: 'module-a', refreshOnly: true, expectedDefinitionRevision: definitionRevision })
  assert.equal(h.draft.error, 'new write rejected', 'publishing the older version does not clear the newer save error')
  assert.equal(h.editor.retryKind, 'save')
  assert.equal(h.draft.entries[0].value.name, 'typed while saving')
  nextSave = body => ({ ok: true, value: snapshot([body.edits[0].rule, h.draft.saved[1]], 'retried') })
  assert.equal(await h.editor.retry(), true)
  assert.deepEqual(h.calls.at(-1).edits.map(edit => edit.previousId), [original.id])
  assert.equal(h.draft.entries[1].value.name, 'unrelated draft')
  assert.equal(h.draft.errorCode, undefined)
})

test('rules bridge: rename/delete use previous identity and CAS; unknown payload and action IDs survive', async () => {
  const next = { ...structuredClone(alpha), id: 'renamed-alpha', name: 'renamed' }
  const h = harness(async body => ({ ok: true, value: body.edits ? snapshot([next], 'saved') : snapshot() }))
  await h.editor.load()
  await h.editor.load()
  assert.deepEqual(h.calls, [{ moduleId: 'module-a' }], 'same loaded draft does not read twice')
  const key = h.draft.entries[0].key
  h.editor.patch(key, next)
  h.editor.remove(h.draft.entries[1].key)
  assert.equal(await h.editor.submit(), true)
  assert.deepEqual(h.calls[1], { moduleId: 'module-a', expectedRevisions: { rules: { alpha: 'baseline', beta: 'baseline' }, settings: 'baseline' }, edits: [
    { previousId: 'alpha', rule: next, settingsChanged: false }, { previousId: 'beta', rule: null },
  ] })
  assert.equal(h.draft.entries[0].key, key)
  assert.equal(h.draft.entries[0].previousId, 'renamed-alpha')
  assert.deepEqual(h.draft.entries[0].value.then[0].config.future, { keep: 42 })
  assert.equal(rulesDirty(h.draft), false)
  await h.editor.submit()
  assert.equal(h.calls.length, 2, 'unchanged submit does not write')
})

test('撤回被拒的启用不重试发布，已启用赢家的选择仍可重试', async () => {
  const h = harness(async body => body.edits
    ? { ok: false, code: 'rules-invalid', message: 'activation rejected' }
    : { ok: true, value: { ...snapshot(), publicationPending: true, publicationError: 'older publish failed' } })
  await h.editor.load()
  const [winner, disabled] = h.draft.entries
  h.editor.patch(disabled.key, { ...disabled.value, enabled: true })
  assert.equal(await h.editor.submitRule(disabled.key, { activateRuleId: beta.id }), false)
  assert.equal(await h.editor.submitRule(disabled.key), false)
  assert.equal(h.calls.length, 2, '切换规则时不能用普通保存取代被拒的互斥选择')
  h.editor.patch(disabled.key, disabled.value)
  assert.equal(await h.editor.submitRule(disabled.key), true)
  assert.equal(h.draft.error, undefined)
  assert.equal(h.draft.publicationError, 'older publish failed')
  assert.deepEqual(h.calls.map(body => [body.activateRuleId, body.refreshOnly]), [[undefined, undefined], [beta.id, undefined]])

  assert.equal(await h.editor.submit({ activateRuleId: winner.value.id }), false)
  assert.equal(h.draft.error, 'activation rejected')
  invalidateRules(h.draft, 'settings')
  assert.equal(await h.editor.load(), true)
  assert.equal(await h.editor.retry(), false)
  assert.deepEqual(h.calls.slice(2).map(body => [body.activateRuleId, body.edits]), [[alpha.id, []], [undefined, undefined], [alpha.id, []]])

  h.editor.patch(disabled.key, { ...disabled.value, name: 'selected' })
  await h.editor.submit({ target: new Set([disabled.key]) })
  h.editor.patch(winner.key, { ...winner.value, name: 'hidden' })
  invalidateRules(h.draft, 'settings')
  assert.equal(await h.editor.load(), true)
  assert.deepEqual(h.calls.at(-1), { moduleId: 'module-a' })
  await h.editor.retry()
  assert.deepEqual(h.calls.at(-1).edits.map(edit => edit.previousId), [beta.id])
})

test('列表选择停用的互斥赢家被拒后，重试不提交其他规则的新草稿', async () => {
  const winner = { ...alpha, groupScope: 'cross-module' }
  const replies = [
    { ok: true, value: snapshot([{ ...winner, enabled: false }, beta]) },
    { ok: false, code: 'rules-invalid' },
    { ok: true, value: snapshot([winner, beta], 'saved') },
  ]
  const { editor, draft, calls } = harness(() => replies.shift())
  await editor.load()
  const [target, other] = draft.entries
  editor.patch(target.key, winner)
  assert.equal(await editor.submit({ activateRuleId: winner.id }), false)
  editor.patch(other.key, { ...beta, name: 'later' })
  assert.ok(await editor.retry())
  assert.deepEqual(calls[2].edits.map(edit => edit.previousId), [winner.id])
  assert.equal(calls[2].activateRuleId, winner.id)
  assert.equal(draft.entries[1].value.name, 'later')
  assert.ok(rulesDirty(draft, other.key))

  for (const rules of [[{ ...winner, enabled: false }, beta], [beta]]) {
    const responses = [
      { ok: true, value: snapshot([winner, beta]) },
      { ok: false, code: 'rules-conflict' },
      { ok: true, value: snapshot(rules, 'remote') },
    ]
    const h = harness(() => responses.shift())
    await h.editor.load()
    assert.equal(await h.editor.submitRule(h.draft.entries[0].key, { activateRuleId: winner.id }), false)
    assert.deepEqual(h.calls[1].edits, [])
    assert.ok(await h.editor.retry())
    assert.deepEqual(h.calls.slice(2), [{ moduleId: 'module-a' }])
    assert.equal(h.draft.error, undefined, '重读确认赢家停用或删除后不再提示重试')
    assert.equal(h.draft.retrySave, undefined)
  }
})

test('互斥选择部分落盘后，另一条规则的紧凑保存保留补选且不重放正文', async () => {
  const winner = { ...alpha, groupScope: 'cross-module' }
  const renamed = { ...beta, name: 'later' }
  const revision = 'b'.repeat(64)
  const replies = [
    { ok: true, value: snapshot([{ ...winner, enabled: false }, beta]) },
    { ok: true, value: { ...snapshot([winner, beta], 'saved'), persisted: true, activationPending: winner.id, publicationPending: true } },
    { ok: true, value: { rule: renamed, persisted: true, ruleRevision: revision, definitionRevision: revision,
      settingsRevision: revision, variablesRevision: revision } },
    { ok: true, value: snapshot([winner, renamed], revision) },
    { ok: false, code: 'rules-invalid' },
    { ok: true, value: snapshot([renamed], 'deleted') },
  ]
  const { editor, draft, calls } = harness(() => replies.shift())
  await editor.load()
  const [target, other] = draft.entries
  editor.patch(target.key, winner)
  assert.equal(await editor.submitRule(target.key, { activateRuleId: winner.id }), false)
  editor.patch(other.key, renamed)
  assert.ok(await editor.submitRule(other.key))
  assert.equal(calls[2].compactEdit, true)
  assert.equal(draft.activationPending, winner.id)
  draft.fields.set(target.key + ':id', { source: winner.id, text: '', error: 'blank' })
  assert.equal(await editor.retry(), false, '补选仍校验赢家自身输入')
  draft.fields.delete(target.key + ':id')
  editor.patch(other.key, { ...renamed, name: 'local' })
  draft.fields.set(other.key + ':id', { source: beta.id, text: '', error: 'blank' })
  editor.setComposing(other.key, true)
  assert.equal(await editor.submit({ target: new Set([target.key]) }), false, '批量提交不隐式补选赢家')
  assert.equal(await editor.submit({ target: new Set([other.key]) }), false, '批量提交仍须通过目标字段校验')
  assert.ok(await editor.retry())
  assert.deepEqual(calls[3], { moduleId: 'module-a', expectedRevisions: { settings: revision, rules: {} }, edits: [], activateRuleId: winner.id })
  assert.equal(draft.activationPending, undefined)
  assert.equal(draft.fields.get(other.key + ':id').text, '')
  assert.equal(draft.entries[1].value.name, 'local')
  assert.deepEqual(draft.saved[1], renamed)
  editor.setComposing(other.key, false)

  assert.equal(await editor.submitRule(target.key, { activateRuleId: winner.id }), false)
  editor.remove(target.key)
  assert.ok(await editor.submitRule(target.key))
  assert.equal(draft.error, undefined, '删除成功后不再提示启用已删除的赢家')
})

test('lost save receipt is reconciled by reading the original module and preserves later input', async () => {
  let stored = alpha
  const h = harness(async body => {
    if (!body.edits) return { ok: true, value: snapshot([stored, beta], stored === alpha ? 'before' : 'after') }
    stored = structuredClone(body.edits[0].rule)
    return { ok: false, code: 'bridge-response-unknown' }
  })
  await h.editor.load()
  const key = h.draft.entries[0].key
  h.editor.patch(key, { ...alpha, name: 'sent' })
  assert.equal(await h.editor.submit(), false)
  h.editor.patch(key, { ...alpha, name: 'later' })
  assert.equal(h.editor.retryKind, 'read')
  assert.equal(await h.editor.submit(), false)
  await h.editor.retry()
  assert.deepEqual(h.calls[2], { moduleId: 'module-a' })
  assert.equal(h.draft.saved[0].name, 'sent')
  assert.equal(h.draft.entries[0].value.name, 'later')
  assert.equal(h.calls.filter(body => body.edits).length, 1)
})

test('rules bridge: shared-alias rejection requires reading and preserves local input', async () => {
  const h = harness(async body => body.edits ? { ok: false, code: 'shared-alias', message: 'detach shared reference' } : { ok: true, value: snapshot() })
  await h.editor.load()
  const key = h.draft.entries[0].key
  const changed = { ...structuredClone(alpha), name: 'local draft', then: [alpha.then[0], beta.then[0]] }
  h.editor.patch(key, changed)
  assert.equal(await h.editor.move(key, key + ':then', 0, 1), false)
  changed.then.reverse()
  assert.equal(h.draft.error, 'detach shared reference')
  assert.equal(h.draft.errorCode, 'shared-alias')
  assert.deepEqual(h.draft.entries[0].value, changed)
  assert.equal(h.draft.revisions.rules.alpha, 'baseline')
  assert.deepEqual(h.calls[1].expectedRevisions, { rules: { alpha: 'baseline' } }, '正文编辑不提交无关规则或状态指纹')
  assert.equal(await h.editor.submit(), false, '重新读取前禁止重放共享引用拒绝的写入')
  assert.equal(h.calls.length, 2)
  assert.equal(h.editor.retryKind, 'read')
  assert.equal(await h.editor.retry(), true, '重试只读新版本，不重放写入')
  assert.deepEqual(h.calls[2], { moduleId: 'module-a' })
  assert.equal(h.draft.errorCode, undefined)
  assert.deepEqual(h.draft.entries[0].value, changed)
  h.switchModule()
  assert.equal(await h.editor.submit(), false)
  assert.equal(h.calls.length, 3)
})

test('新建条件与空白规则留在草稿；无效字段不提交，后台读取不删除，修正后完整保存', async () => {
  const h = harness(async body => ({ ok: true, value: body.edits
    ? snapshot(body.edits.map(edit => edit.rule).filter(Boolean), 'saved') : snapshot() }))
  await h.editor.load()
  const entry = h.draft.entries[0]
  const condition = { scope: { audience: 'main' } }
  h.editor.patch(entry.key, { ...entry.value, if: condition })
  h.draft.fields.set(entry.key + ':if', { source: '{}', text: '{', error: '未完成 JSON' })
  assert.equal(await h.editor.submit(), false)
  assert.equal(h.calls.length, 1, '无效输入只留草稿，不发保存请求')
  await h.editor.load(true)
  assert.deepEqual(h.draft.entries[0].value.if, condition)
  assert.equal(h.draft.fields.get(entry.key + ':if').text, '{', '刷新不删除未完成条件')
  h.draft.fields.clear()
  assert.equal(await h.editor.submit(), true)
  assert.deepEqual(h.calls.at(-1).edits[0].rule.if, condition, '新条件跟随完整规则提交')
  const blank = { id: '', then: [] }, key = h.editor.add(blank)
  h.draft.fields.set(key + ':id', { source: '', text: '', error: '请输入规则标识' })
  assert.equal(await h.editor.submit(), false)
  await h.editor.load(true)
  assert.deepEqual(h.draft.entries.find(item => item.key === key).value, blank, '未完成的新规则不会被远端列表隐藏')
})

test('rules bridge: conflict recovery reads remote, preserves local input and never repeats an old write', async () => {
  let reads = 0
  const remote = { ...alpha, name: 'remote change' }
  const h = harness(async body => {
    if (body.edits) return { ok: false, code: 'rules-conflict', message: 'revision changed' }
    reads++
    if (reads === 2) return { ok: false, message: 'offline' }
    return { ok: true, value: reads === 1 ? snapshot() : snapshot([remote, beta], 'remote') }
  })
  await h.editor.load()
  h.editor.patch(h.draft.entries[0].key, { ...alpha, name: 'keep local' })
  await h.editor.submit()
  assert.equal(await h.editor.retry(), false)
  assert.equal(await h.editor.submit(), false)
  assert.equal(await h.editor.retry(), false, 'remote change requires explicit conflict handling')
  assert.equal(h.draft.entries[0].value.name, 'keep local')
  assert.equal(h.draft.remote.rules[0].name, 'remote change')
  assert.equal(h.calls.filter(call => call.edits).length, 1)
  h.editor.discard()
  assert.equal(h.draft.entries[0].value.name, 'remote change')
  assert.equal(h.draft.revisions.rules.alpha, 'remote')
})

test('rules bridge: first creation stores the complete result without an active view and retries only publication', async () => {
  const created = { id: 'first', enabled: false, then: [] }
  let pending = true
  const h = harness(async body => ({ ok: true, value: { ...snapshot([created], pending ? 'created' : 'published'),
    ...(body.createRule ? { createdRuleId: 'first', publicationError: 'publish failed' } : {}), publicationPending: pending,
  } }))
  const result = await h.editor.create(created, false)
  assert.equal(result.ok, true)
  assert.deepEqual(h.calls[0], { moduleId: 'module-a', expectedRulesAbsent: true, createRule: created })
  assert.equal(h.draft.loaded, true)
  assert.equal(h.draft.entries[0].value.id, 'first')
  assert.equal(h.draft.entries[0].value.enabled, false)
  assert.equal(h.editor.retryKind, 'publish')
  assert.equal(h.draft.publicationError, 'publish failed')
  assert.equal(await h.editor.submit(), false, 'a refresh receipt can still be pending')
  assert.equal(h.draft.publicationError, undefined)
  pending = false
  h.editor.patch(h.draft.entries[0].key, { ...created, name: 'unsaved' })
  assert.equal(await h.editor.retry(), true)
  assert.deepEqual(h.calls.slice(1), Array(2).fill({ moduleId: 'module-a', refreshOnly: true }))
  assert.equal(h.calls.filter(call => call.createRule).length, 1)
  assert.equal(h.draft.publicationPending, false)
  assert.equal(h.draft.revisions.rules.first, 'published')
  assert.equal(h.draft.entries[0].value.name, 'unsaved')
})

test('rules bridge: unknown creation can be retried only after readback confirms it did not write', async (t) => {
  const created = { id: 'first', then: [{ id: 'text', kind: 'inject-text', config: { text: 'body' } }] }
  const drafts = createWorkspaceDrafts(), calls = [], effects = [], receipts = []
  const draft = getRulesDraft(drafts, 'module-a')
  let readable = false
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const request = JSON.parse(body)
    calls.push(request)
    return Response.json(request.createRule && readable
      ? { ok: true, value: { ...snapshot([created]), createdRuleId: created.id } }
      : { ok: false, code: readable ? 'module-not-declared' : 'bridge-response-unknown' })
  })
  const enqueue = async task => task()
  const writer = createTemplateRuleWriter({ t: translate, drafts, modules: () => [], changed() {}, enqueue,
    markDeclared: (id, section) => effects.push([id, section]),
    actions: { enable: async (id, enabled) => {
      effects.push([id, 'enable', enabled])
      return { ok: false, message: 'enable failed' }
    } },
  })
  const editor = createRuleEditor('module-a', draft, { isCurrent: () => true, changed() {},
    t: translate, request: body => bridgeCall(translate, 'rules', body, 'module-a'),
    enqueue: (_id, task) => enqueue(task),
  })
  const result = await writer('module-a', created, true, receipt => receipts.push(receipt))
  assert.equal(result.ok, false)
  assert.equal(draft.pending !== undefined, true)
  assert.equal(await editor.retry(), false)
  assert.equal(draft.retryCreate, undefined)
  assert.equal(calls.filter(call => call.createRule).length, 1)
  readable = true
  assert.equal(await editor.retry(), false)
  assert.equal(draft.pending, undefined)
  assert.equal(editor.retryKind, 'save')
  assert.equal(calls.filter(call => call.createRule).length, 1)
  assert.deepEqual(effects, [])
  assert.equal(await editor.retry(), true)
  assert.deepEqual(calls.filter(call => call.createRule), [calls[0], calls[0]])
  assert.deepEqual(effects, [['module-a', 'rules'], ['module-a', 'enable', true]])
  assert.deepEqual(receipts.map(receipt => [receipt.value.createdRuleId, receipt.moduleEnableError]), [['first', 'enable failed']])
  assert.equal(draft.entries[0].value.id, created.id)
})

test('rules bridge: queued save and in-flight read survive leaving the view without losing input', async () => {
  let finish
  let dispatch
  const pending = new Promise(resolve => { finish = resolve })
  const h = harness(async body => body.edits ? pending : { ok: true, value: snapshot() },
    (_id, task) => new Promise(resolve => { dispatch = () => resolve(task()) }))
  await h.editor.load()
  const key = h.draft.entries[0].key
  h.editor.patch(key, { ...alpha, name: 'sent' })
  const saving = h.editor.submit()
  await Promise.resolve()
  h.editor.patch(key, { ...alpha, name: 'typed later' })
  h.switchModule()
  dispatch()
  finish({ ok: true, value: snapshot([{ ...alpha, name: 'sent' }, beta], 'saved') })
  assert.equal(await saving, true)
  assert.equal(h.draft.saved[0].name, 'sent')
  assert.equal(h.draft.entries[0].value.name, 'typed later')
  assert.equal(h.draft.revisions.rules.alpha, 'saved')
  assert.equal(h.draft.entries[0].key, key)
  let readDone
  const delayed = harness(() => new Promise(resolve => { readDone = resolve }))
  const loading = delayed.editor.load()
  delayed.switchModule()
  readDone({ ok: true, value: snapshot([alpha], 'read-after-leave') })
  assert.equal(await loading, true)
  assert.equal(delayed.draft.loaded, true)
  assert.equal(delayed.draft.revisions.rules.alpha, 'read-after-leave')
})

test('批量写入遇到版本冲突，重读确认后仅重试原目标，保留其他草稿', async () => {
  const { moduleRoot } = isolatedHome('pt-batch-retry-')
  const { restoreModuleRules } = await import('../../src/host/module-slices.ts')
  const { readModuleRules, editModuleRules } = await import('../../src/host/module-rules.ts')
  const dir = join(moduleRoot, 'module-a')
  mkdirSync(dir, { recursive: true })
  const original = { id: 'first', then: [{ id: 'reply', kind: 'stream-output' }] }
  writeFileSync(join(dir, 'module.yml'), JSON.stringify({ id: 'module-a', capabilities: [{ use: 'plugin.rules' }], rules: [original, { ...original, id: 'second' }, beta] }))
  restoreModuleRules(dir)
  const request = ({ edits, expectedRevisions }) => {
    try {
      const saved = edits ? editModuleRules(dir, { edits, expectedRevisions }) : readModuleRules(dir)
      return { ok: true, value: saved }
    } catch (error) {
      if (error.code !== 'rules-conflict') throw error
      return { ok: false, code: error.code, message: error.message }
    }
  }
  const { editor, draft } = harness(request)
  assert.equal(await editor.load(), true)
  const [first, second, other] = draft.entries
  const owners = [{ moduleId: 'module-a', draft, editor }]
  const visible = new Map([['module-a', new Set([first.key, second.key])]])
  draft.fields.set(other.key + ':full', { source: '{}', text: '{', error: 'unfinished' })
  const plan = planRuleBatch(owners, visible, [{ id: 'module-a', enabled: true, facts: { editable: true } }])
  assert.deepEqual(plan.disable, visible)
  const rename = name => editModuleRules(dir, { expectedRevisions: readModuleRules(dir).revisions,
    edits: [{ previousId: original.id, rule: name ? { ...original, name } : original }] })
  rename('concurrent')
  editor.patch(other.key, { ...other.value, name: 'unsubmitted' })
  let submission
  const submit = editor.submit
  editor.submit = options => (submission = submit(options))
  const receipt = submitRuleBatch(owners, plan, 'disable')
  assert.equal(ruleBatchProgress(receipt, owners).busy, true)
  assert.equal(await submission, false)
  assert.equal(draft.errorCode, 'rules-conflict')
  assert.equal(ruleBatchProgress(receipt, owners).clean, false)
  assert.equal(await editor.retry(), false)
  assert.equal(readModuleRules(dir).rules[0].name, 'concurrent')
  rename()
  assert.equal(await editor.retry(), true)
  assert.equal(editor.retryKind, 'save')
  assert.ok(draft.error)
  assert.equal(await editor.submitRule(first.key), false, '切换规则时不单独重提失败批次中的一条')
  assert.ok(draft.error)
  editor.patch(first.key, { ...draft.entries[0].value, id: 'renamed' })
  assert.equal(await editor.retry(), true)
  const [saved, peer, untouched] = readModuleRules(dir).rules
  assert.equal(saved.id, 'renamed')
  assert.equal(saved.enabled, false)
  assert.equal(peer.enabled, false)
  assert.equal(untouched.name, undefined)
  assert.equal(draft.entries[2].value.name, 'unsubmitted')
  assert.equal(draft.fields.get(other.key + ':full').text, '{')

  acceptPublication(draft, { persisted: true, publicationError: 'pending' })
  const pending = ruleBatchProgress(receipt, owners)
  assert.deepEqual([pending.saved, pending.pending], [2, 2])
  editor.setEnabled(new Set([first.key]), true)
  assert.equal(await editor.submitRule(first.key), true)
  const after = ruleBatchProgress({ ...receipt, members: pending.remaining }, owners)
  assert.deepEqual([after.saved, after.unsaved, after.pending], [2, 0, 0])
  assert.equal(readModuleRules(dir).rules[0].enabled, true)
})

test('批量启停只提交可改且状态有变化的筛选项，互斥冲突和隐藏赢家不被覆盖', () => {
  const owner = (moduleId, rules) => {
    const draft = getRulesDraft(createWorkspaceDrafts(), moduleId)
    Object.assign(draft, snapshot(rules), { loaded: true, saved: rules,
      entries: rules.map(value => ({ key: value.id, previousId: value.id, value })) })
    return { moduleId, draft }
  }
  const modules = ['a', 'b', 'readonly'].map(id => ({ id, enabled: true, facts: { editable: id !== 'readonly' } }))
  const a = owner('a', [alpha, beta, { id: 'visible', enabled: false }, { id: 'hidden', enabled: false },
    { id: 'peer', groupScope: 'cross-module', group: 'shared', exclusive: true }])
  const b = owner('b', [{ ...alpha, enabled: false }, beta, { id: 'other', enabled: false, groupScope: 'cross-module', group: 'shared' }])
  const readonly = owner('readonly', [alpha])
  const selected = new Map([['a', new Set(['beta', 'visible'])], ['b', new Set(['alpha', 'beta', 'other'])], ['readonly', new Set(['alpha'])]])
  const plan = planRuleBatch([a, b, readonly], selected, modules)
  assert.deepEqual(plan.enable, new Map([['a', new Set(['visible'])]]))
  assert.equal(plan.skipped, 4)
  assert.equal(plan.disable.size, 0)
  assert.equal(planRuleBatch([readonly], selected, modules).disable.size, 0)
  selected.set('a', new Set(['alpha']))
  a.draft.composing = new Set(['beta'])
  assert.deepEqual(planRuleBatch([a, b], selected, modules).disable, new Map([['a', new Set(['alpha'])]]))
  a.draft.composing.add('alpha')
  assert.equal(planRuleBatch([a, b], selected, modules).disable.size, 0)
  a.draft.composing.clear()
  a.draft.fields.set('alpha:full', { source: '{}', text: '{', error: 'unfinished' })
  assert.equal(planRuleBatch([a, b], selected, modules).disable.size, 0)
})
