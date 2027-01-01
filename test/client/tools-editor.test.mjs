import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { idlePublication, fakeReq, fakeRes, isolatedHome, makeHostContext } from '../fixtures/host-harness.mjs'
import { bridgeCall } from '../../src/client/data/bridge-client.ts'
import { createModuleConfigOrderSession } from '../../src/client/data/use-module-config-order.ts'
import { createPromptToolStore } from '../../src/client/data/use-prompt-tool-store.ts'
import { createRuleEditor, getRulesDraft } from '../../src/client/data/rule-drafts.ts'
import { capabilityEditor, createWorkspaceDrafts, poolDirty } from '../../src/client/data/workspace-drafts.ts'
import { createToolsEditor } from '../../src/client/data/tools-editor.ts'
import { isModuleSettingsCard, layerCards, moduleSettingsLayers, toolSettingsDeclared } from '../../src/client/data/layer-cards.ts'
import { engineGroupParamKeys } from '../../src/shared/capabilities/module-configuration.ts'
import { moduleFactsView, resolveModuleFacts, resolveModuleParams } from '../../src/host/module-params.ts'
import { PROMPT_TOOL_DICTS } from '../../src/client/locales.ts'
import { toolAllowRemoval, toolDiscovery } from '../../src/client/features/prompts/tool-visibility.ts'
import { createMask } from '../../src/engine/actions/shared.ts'
import { prepareToolVisibility } from '../../src/engine/actions/tool-visibility.ts'

const t = key => PROMPT_TOOL_DICTS.en[key]

async function editorBridge(context, { ids = ['example'], refresh = idlePublication.refresh, schedulePublication = idlePublication.schedulePublication, definition, get } = {}) {
  const { moduleRoot } = isolatedHome('pt-editor-')
  const { registerSettingsBridge } = await import('../../src/runtime/settings-bridge.ts')
  const { restoreModuleRules } = await import('../../src/host/module-slices.ts')
  for (const id of ids) {
    const dir = join(moduleRoot, id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'module.yml'), JSON.stringify({ id, modules: ['tool-git-bash'], ...definition }))
    restoreModuleRules(dir)
  }
  const { ctx, handlers } = makeHostContext({ get, effect: run => context.after(run()) })
  registerSettingsBridge(ctx, { models: () => ({ available: false, providers: [] }), refresh, schedulePublication,
    moduleDirectory: subject => ids.includes(subject) ? join(moduleRoot, subject) : '' })
  context.mock.method(globalThis, 'fetch', async (path, { body, headers }) => {
    const res = fakeRes()
    await handlers.get(path)(fakeReq({ raw: body, headers }), res)
    return new Response(res.body, { status: res.status })
  })
  return ids[0]
}

test('冷态会话元数据读取失败时保留模块列表，不加载其他工作区指令', async context => {
  const id = await editorBridge(context, {
    get: key => key === 'sessionPersistence' ? { async stat() { throw new Error('session unavailable') } } : undefined,
  })
  const owner = createPromptToolStore({ isConnected: () => false }, t)
  context.after(owner.dispose)
  await owner.getSnapshot().openWorkspace('cold')
  const store = owner.getSnapshot()
  assert.ok(store.meta.modules.some(module => module.id === id))
  assert.equal(store.instructionsFor('cold').editor.getPool().contextId, null)
  assert.equal(store.noticeKind, 'error')
})

async function registerClientModules() {
  const { registerHooks } = await import('node:module')
  const ts = (await import('typescript')).default
  // Load the published registry sources without the browser's module loader.
  const slots = import.meta.resolve('@deepseek-ai/dsh-client-ui-slots/src/client/index.ts')
  return registerHooks({
    resolve(id, context, next) {
      return id === '@deepseek-ai/dsh-client-ui-slots/client' ? { url: slots, shortCircuit: true } : next(id, context)
    },
    load(url, context, next) {
      if (url.endsWith('.module.css')) return { format: 'module', source: 'export default {}', shortCircuit: true }
      if (!url.endsWith('.tsx') && !(url.includes('dsh-client-ui-') && url.endsWith('.ts'))) return next(url, context)
      const source = ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2024, jsx: ts.JsxEmit.ReactJSX },
      }).outputText
      return { format: 'module', source, shortCircuit: true }
    },
  })
}

async function hookClient(context, refresh = () => {}) {
  const { Context } = await import('@deepseek-ai/cordis')
  const hook = await registerClientModules()
  try {
    const { SlotRegistry } = await import('@deepseek-ai/dsh-client-ui-renderer/src/client/registry.ts')
    const { createHostHookReceiver } = await import('../../src/client/app/host-hooks.tsx')
    const ctx = new Context()
    context.after(() => ctx.fiber.dispose())
    await ctx.use(SlotRegistry)
    let update
    const plugin = ctx.use({ inject: ['slots'], apply(scope) { update = createHostHookReceiver(scope, refresh) } })
    await plugin
    return { ctx, update, plugin }
  } finally { hook.deregister() }
}

test('客户端规则按配置增撤，精确标注工具并让出已有和后到的权限说明', async context => {
  const { ctx, update, plugin } = await hookClient(context)
  const tool = 'tool.call.annotation', permission = 'permission.confirmation.content'
  const badge = label => ({ capability: tool, value: { toolName: 'check', label } })
  const notice = preset => ({ capability: permission, value: { preset, text: 'extra' } })
  const render = toolName => renderToStaticMarkup(createElement(ctx.slots.entries(tool)[0].component, { toolName }))
  const keys = () => ctx.slots.entries(permission).map(entry => entry.options.key).sort()
  update([badge('<first>'), badge('second'), notice('late')])
  const declare = () => ctx.slots.register({ name: 'root', children: {
    [tool]: { kind: 'list', scope: 'session', inline: true }, [permission]: { kind: 'keyed', scope: 'root' },
  } }, () => null)
  const collapse = declare()
  assert.match(render('check'), /&lt;first&gt;/)
  assert.equal(render('check2'), '')
  assert.deepEqual(keys(), ['late'])
  const other = () => 'occupied'
  ctx.slots.register({ name: permission, key: 'late' }, other)
  ctx.slots.register({ name: permission, key: 'early', priority: 9 }, other)
  assert.equal(ctx.slots.entriesOfSlot(permission).find(entry => entry.options.key === 'late').component, other)
  await Promise.resolve()
  assert.deepEqual(keys(), ['early', 'late'])
  update([badge('next'), notice('early'), notice('free')])
  assert.match(render('check'), /next/)
  assert.deepEqual(keys(), ['early', 'free', 'late'])
  const free = ctx.slots.entries(permission).find(entry => entry.options.key === 'free')
  assert.match(renderToStaticMarkup(createElement(free.component, { preset: 'free' })), /extra/)
  update([])
  assert.equal(ctx.slots.entries(tool).length, 0)
  assert.deepEqual(keys(), ['early', 'late'])
  update([notice('free')])
  collapse()
  declare()
  assert.deepEqual(keys(), ['free'])
  await plugin.dispose()
  assert.deepEqual(keys(), [])
})

test('子代理结束层的空参数显示默认动作，不改写已有配置', async context => {
  const hook = await registerClientModules()
  context.after(() => hook.deregister())
  const { getEngineMeta } = await import('../../src/engine/schema.ts')
  const { CanvasChoiceContext } = await import('../../src/client/ui/MenuSelect.tsx')
  const { RuleParameterFields } = await import('../../src/client/features/prompts/RuleFields.tsx')
  const config = { layer: 'subagent-end', params: null }
  const fields = createElement(RuleParameterFields, {
    t, fieldKey: 'action', fields: new Map(), engineMeta: getEngineMeta(), value: { kind: 'inject-text', config }, omit: ['kind'],
  })
  const rendered = renderToStaticMarkup(createElement(CanvasChoiceContext, { value: t }, fields))
  assert.ok(rendered.includes(t('triggers.option.observe')))
  assert.ok(rendered.includes(t('triggers.option.inject-main-external')))
  assert.equal(config.params, null)
})

for (const retry of [false, true]) test(`客户端规则只在本地命令成功后刷新工作台，作废在途${retry ? '重试' : '初读'}并保留草稿`, async context => {
  const id = await editorBridge(context, { ids: ['draft', 'clean', 'reading'], definition: { rules: [] } })
  const owner = createPromptToolStore({ isConnected: () => true }, t)
  context.after(owner.dispose)
  await owner.getSnapshot().openWorkspace()
  const store = owner.getSnapshot()
  context.after(store.openParams(id))
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const close = store.openParams('clean')
  await tick()
  assert.ok((await bridgeCall(t, 'paramOverrides', { expectedModuleId: 'clean', overrides: { gitBashEnabled: false } }, 'clean')).ok)
  store.setModuleParam(id, 'gitBashExecutable', 'draft')
  const enabled = () => owner.getSnapshot().meta.modules.find(item => item.id === id).enabled === true
  const initial = enabled()
  assert.ok((await bridgeCall(t, 'moduleEnable', { id, enabled: !initial })).ok)
  const { ctx, update } = await hookClient(context, owner.commandExecuted)
  const emit = (name = 'prompt-tool', kind = 'success') => ctx.emit('command/executed', 'session', name, { kind })
  emit()
  await tick()
  assert.equal(enabled(), initial)
  const request = globalThis.fetch
  const release = Promise.withResolvers()
  const holdNextRead = () => {
    const captured = Promise.withResolvers()
    request.mock.mockImplementationOnce(async (...args) => {
      const response = await request(...args)
      captured.resolve()
      await release.promise
      return response
    })
    return captured.promise
  }
  const paramsRead = holdNextRead()
  context.after(store.openParams('reading'))
  await paramsRead
  const draft = getRulesDraft(store.editorDrafts, 'reading')
  const editor = createRuleEditor('reading', draft, {
    t, isCurrent: () => true, changed: () => store.publishDrafts('reading'),
    request: body => bridgeCall(t, 'rules', body, 'reading'),
  })
  if (retry) {
    request.mock.mockImplementationOnce(async () => new Response(null, { status: 503 }))
    assert.equal(await editor.load(), false)
  }
  const rulesRead = holdNextRead()
  const stale = retry ? editor.retry() : editor.load()
  await rulesRead
  const createRule = { id: 'added', then: [{ id: 'text', kind: 'inject-text', config: { text: 'added' } }] }
  assert.ok((await bridgeCall(t, 'rules', { expectedModuleId: 'reading', createRule }, 'reading')).ok)
  assert.ok((await bridgeCall(t, 'paramOverrides', { expectedModuleId: 'reading', overrides: { gitBashEnabled: false } }, 'reading')).ok)
  update([{ capability: 'command/executed', value: true }])
  emit('other')
  emit('prompt-tool', 'error')
  await tick()
  assert.equal(enabled(), initial)
  emit()
  close()
  await context.waitFor(() => assert.equal(enabled(), !initial))
  assert.notEqual(draft.retry, 'read', '过期读取不能阻止挂载的编辑器获取新状态')
  assert.ok(await editor.load())
  release.resolve()
  assert.equal(await stale, false)
  assert.deepEqual(draft.saved.map(rule => rule.id), ['added'])
  await tick()
  assert.equal(store.moduleParamsOf('reading').gitBashEnabled, false)
  assert.equal(store.moduleParamsOf(id).gitBashExecutable, 'draft')
  assert.ok(poolDirty(store.editorDrafts, id))
  context.after(store.openParams('clean'))
  await tick()
  assert.equal(store.moduleParamsOf('clean').gitBashEnabled, false)
  update([])
  assert.ok((await bridgeCall(t, 'moduleEnable', { id, enabled: initial })).ok)
  emit()
  await tick()
  assert.equal(enabled(), !initial)
})

test('旧模块列表响应不能覆盖后一次刷新的成功状态', async context => {
  await editorBridge(context)
  const owner = createPromptToolStore({ isConnected: () => false }, t)
  context.after(owner.dispose)
  const { moduleActions } = owner.getSnapshot()
  const release = Promise.withResolvers()
  const request = globalThis.fetch
  request.mock.mockImplementationOnce(async (...args) => {
    const response = await request(...args)
    await release.promise
    return response
  })
  const previous = moduleActions.refresh()
  assert.equal(await moduleActions.refresh(), true)
  release.resolve()
  await previous
  assert.equal(moduleActions.getEnableState().refreshFailed, false)
})

test('排序在旧读取期间收到失效后补读，冲突重读完成前阻止再次提交', async context => {
  const rules = ['alpha', 'beta'].map(id => ({ id, then: [{ id: 'text', kind: 'inject-text', config: { text: id } }] }))
  const id = await editorBridge(context, { definition: { modules: ['rule-engine'], rules } })
  assert.equal((await bridgeCall(t, 'moduleEnable', { id, enabled: true })).ok, true)
  const reverse = async () => {
    const { revision, entries } = (await bridgeCall(t, 'moduleConfigOrder')).value
    const next = entries.reverse().map(({ moduleId, configId }) => ({ moduleId, configId }))
    assert.equal((await bridgeCall(t, 'moduleConfigOrder', { expectedRevision: revision, entries: next })).ok, true)
  }
  let hold = Promise.withResolvers()
  const order = createModuleConfigOrderSession({ t, request: async body => {
    const result = await bridgeCall(t, 'moduleConfigOrder', body)
    if (!body) await hold.promise
    return result
  } })
  context.after(order.dispose)
  const first = order.load(id, 'before', 1)
  await reverse()
  void order.load(id, 'after', 1)
  hold.resolve()
  await first
  assert.equal(order.state.snapshot.revision, (await bridgeCall(t, 'moduleConfigOrder')).value.revision)
  await reverse()
  hold = Promise.withResolvers()
  const [target, source] = order.state.snapshot.entries
  const saving = order.move(source, target)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(order.state.busy, true)
  assert.equal(await order.move(source, target), false)
  hold.resolve()
  assert.equal(await saving, false)
  assert.equal(order.state.busy, false)
  assert.equal(order.state.snapshot.revision, (await bridgeCall(t, 'moduleConfigOrder')).value.revision)
})

test('改名后可直接移动规则，插入点变化仍拒绝旧排序', async context => {
  const rules = ['alpha', 'beta'].map(id => ({ id, then: [{ id: 'text', kind: 'inject-text', config: { text: id } }] }))
  const id = await editorBridge(context, { definition: { modules: ['rule-engine'], rules } })
  assert.ok((await bridgeCall(t, 'moduleEnable', { id, enabled: true })).ok)
  const edit = async rule => {
    const { definitionRevision, revisions } = (await bridgeCall(t, 'rules', { expectedModuleId: id }, id)).value
    const result = await bridgeCall(t, 'rules', {
      expectedModuleId: id, compactEdit: true, baseDefinitionRevision: definitionRevision,
      expectedRevisions: { rules: { [rule.id]: revisions.rules[rule.id] } }, edits: [{ previousId: rule.id, rule }],
    }, id)
    assert.ok(result.ok, result.message)
  }
  const reverse = ({ revision, entries }) => bridgeCall(t, 'moduleConfigOrder', {
    expectedRevision: revision, entries: entries.toReversed().map(({ moduleId, configId }) => ({ moduleId, configId })),
  })
  const order = (await bridgeCall(t, 'moduleConfigOrder')).value
  await edit({ ...rules[0], name: 'renamed' })
  const moved = await reverse(order)
  assert.ok(moved.ok, moved.message)
  assert.deepEqual(moved.value.entries.map(entry => entry.name), ['beta', 'renamed'])
  await edit({ id: 'beta', then: [{ id: 'text', kind: 'inject-text', config: { text: 'beta', position: 'before-all' } }] })
  assert.equal((await reverse(moved.value)).code, 'module-config-order-conflict')
})

test('移动优先占用邻位，越过首位时只交换双方序号并拒绝旧版本', async context => {
  const ids = ['left', 'right']
  const rules = ['first', 'last'].map(id => ({ id, then: [{ id: 'text', kind: 'inject-text', config: { text: id } }] }))
  await editorBridge(context, { ids, definition: { modules: ['rule-engine'], rules } })
  for (const id of ids) assert.ok((await bridgeCall(t, 'moduleEnable', { id, enabled: true })).ok)
  const read = async () => (await bridgeCall(t, 'moduleConfigOrder')).value
  const initial = await read()
  const [first, last, source, untouched] = initial.entries
  const up = (expectedRevision, target) => bridgeCall(t, 'moduleConfigOrder', {
    expectedRevision, move: [source, target].map(({ moduleId, configId }) => ({ moduleId, configId })),
  })
  const gap = await up(initial.revision, last)
  assert.ok(gap.ok, gap.message)
  const moved = { ...source, sequence: last.sequence - 1 }
  assert.deepEqual(gap.value.moved, [moved])
  assert.deepEqual(await read(), { revision: gap.value.revision, entries: [first, moved, last, untouched] })
  assert.equal((await up(initial.revision, first)).code, 'module-config-order-conflict')
  const swap = await up(gap.value.revision, first)
  assert.ok(swap.ok, swap.message)
  assert.equal(swap.value.changes.length, 2)
  assert.deepEqual(await read(), { revision: swap.value.revision, entries: [
    { ...source, sequence: first.sequence }, { ...first, sequence: moved.sequence }, last, untouched,
  ] })
})

test('全局变量提交使其他模块的干净副本更新，保留未提交副本和冲突检查', async context => {
  const ids = ['left', 'right', 'dirty']
  await editorBridge(context, { ids })
  const owner = createPromptToolStore({ isConnected: () => false }, t)
  context.after(owner.dispose)
  await owner.getSnapshot().openWorkspace()
  const store = owner.getSnapshot()
  for (const id of ids) store.setModuleVariablesScope(id, 'global')
  await new Promise(resolve => setImmediate(resolve))
  const row = value => [{ id: 1, name: 'shared', value }]
  store.setModuleVariables('dirty', row('local'))
  store.setModuleVariables('right', row('sent'))
  assert.equal(await store.saveModuleVariables('right'), true)
  context.after(store.openModuleVariables('left', 'global'))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(store.moduleVariables('left').values, { shared: 'sent' })
  assert.equal(await store.saveModuleVariables('dirty'), false)
  assert.deepEqual(store.moduleVariables('dirty').values, { shared: 'local' })
  assert.deepEqual((await bridgeCall(t, 'moduleVariables', { scope: 'global' }, 'left')).value.global, { shared: 'sent' })
})

test('已删除能力的发布失败可从共享工作台重试，无需再次删除', async context => {
  const { createPublicationQueue } = await import('../../src/runtime/publication/queue.ts')
  let published = false
  const queue = createPublicationQueue({
    async publish() { if (!published) throw Error('busy') },
    warn() {},
  })
  context.after(queue.dispose)
  const id = await editorBridge(context, {
    schedulePublication: queue.schedule,
    refresh: (moduleId, revision) => revision ? queue.flushVersion(moduleId, revision) : queue.flush(moduleId),
  })
  const owner = createPromptToolStore({ isConnected: () => false }, t)
  context.after(owner.dispose)
  await owner.getSnapshot().openWorkspace()
  const store = owner.getSnapshot()
  assert.equal((await store.removeModuleCapability(id, 'tool-git-bash')).ok, true)
  await queue.settled()
  assert.equal(queue.failures(id).length, 1)
  assert.ok(owner.getSnapshot().pendingCapabilityRemovals.has(id))
  const saved = (await store.moduleActions.readCapabilities(id)).value.snapshot
  assert.deepEqual(saved.modules, [])
  published = true
  assert.equal((await owner.getSnapshot().retryModuleCapability(id)).publication.pending, false)
  assert.deepEqual(queue.failures(id), [])
  assert.equal((await store.moduleActions.readCapabilities(id)).value.snapshot.revision, saved.revision)
  assert.equal(owner.getSnapshot().pendingCapabilityRemovals.has(id), false)
})

test('排队的参数只提交已确认字段，覆盖导入识别排队写入和后续草稿', async context => {
  const id = await editorBridge(context, { ids: ['example', 'other'] })
  const owner = createPromptToolStore({ isConnected: () => false }, t)
  context.after(owner.dispose)
  await owner.getSnapshot().openWorkspace()
  const store = owner.getSnapshot()
  context.after(store.openParams(id))
  context.after(store.openParams('other'))
  await new Promise(resolve => setImmediate(resolve))
  const gate = Promise.withResolvers()
  void store.enqueueRuleTask(() => gate.promise)
  store.setModuleParam(id, 'gitBashEnabled', false)
  const pending = store.persistParamOverrides(id, 'gitBashEnabled')
  store.setModuleParam(id, 'gitBashEnabled', true)
  assert.equal(poolDirty(store.editorDrafts, id), true)
  store.setModuleParam(id, 'gitBashEnabled', false)
  store.setModuleParam(id, 'gitBashExecutable', 'partial')
  gate.resolve()
  await pending
  const result = await bridgeCall(t, 'paramOverrides', {}, id)
  assert.deepEqual(result.value.overrides, { gitBashEnabled: false })
  assert.equal(store.moduleParamsOf(id).gitBashExecutable, 'partial')
  assert.equal(poolDirty(store.editorDrafts, id), true)
  assert.equal(poolDirty(store.editorDrafts, 'other'), false)
  store.setModuleParam(id, 'gitBashExecutable', 'complete')
  await store.persistParamOverrides(id, 'gitBashExecutable')
  assert.equal(poolDirty(store.editorDrafts, id), false)
  assert.ok(owner.getSnapshot().meta.modules.find(module => module.id === id).declares.includes('layerSettings'))
  store.setModuleParam('other', 'gitBashEnabled', false)
  await store.persistParamOverrides('other', 'gitBashEnabled')
  assert.deepEqual((await bridgeCall(t, 'paramOverrides', {}, 'other')).value.overrides, { gitBashEnabled: false })
})

test('移除保留限制须解除依赖，空保留名单仍限权，移除后继续执行排除名单', () => {
  const action = { id: 'gate', kind: 'tool-visibility', allow: [], deny: ['read'], extension: 1 }
  const rule = { id: 'sample', then: [action] }
  const blocks = item => createMask(item, item.id, 'test').blocks
  const removed = toolAllowRemoval(rule, action)
  assert.equal(blocks(action)('list'), true)
  assert.equal(blocks(removed)('list'), false)
  assert.equal(blocks(removed)('read'), true)
  assert.equal(removed.extension, 1)
  assert.doesNotThrow(() => prepareToolVisibility(toolAllowRemoval(rule, { ...action, deny: undefined }), 'test'))
  assert.equal(toolAllowRemoval(rule, { ...action, requireMatch: true }), 'options')
  assert.equal(toolAllowRemoval(rule, { ...action, discovery: { kind: 'tools' } }), 'options')
  const catalog = { kind: 'inject-text', id: 'notice', config: { fill: 'tool-catalog', params: { action: 'gate' } } }
  assert.equal(toolAllowRemoval({ ...rule, else: [{ if: {}, then: [catalog] }] }, action), 'catalog')
})

test('重新开启按需解锁可通过引擎校验，留空可选项不覆盖默认值或其他字段', () => {
  const action = { kind: 'tool-visibility', id: 'gate', allow: [] }
  assert.doesNotThrow(() => prepareToolVisibility({ ...action, discovery: toolDiscovery() }, 'test'))
  const discovery = toolDiscovery({ tool: 'custom', key: 'names', future: true })
  assert.deepEqual(toolDiscovery({ ...discovery, key: '' }), { kind: 'tools', tool: 'custom', future: true })
  assert.deepEqual(toolDiscovery({ ...discovery, tool: ' ' }), { kind: 'tools', key: 'names', future: true })
})

test('显式能力保留模块参数入口，只有旧声明允许从原入口移除', () => {
  const inspect = definition => {
    const spec = { id: 'sample', ...definition }
    const facts = moduleFactsView(resolveModuleFacts(spec, resolveModuleParams(spec), undefined, true))
    const module = { id: spec.id, declares: Object.keys(spec), facts }
    const cards = layerCards([module], 'tool-pipeline', spec.id)
    const parameters = cards.filter(card => card.kind === 'param').flatMap(card => engineGroupParamKeys(card.id))
    const removable = cards.filter(card => card.kind === 'capability').map(card => card.id)
    const assets = cards.filter(card => card.kind === 'asset' && isModuleSettingsCard(card, toolSettingsDeclared(module))).map(card => card.id)
    return { layers: [...moduleSettingsLayers(module)], parameters, removable, assets }
  }
  const modern = inspect({ capabilities: [{ use: 'plugin.git-bash' }] })
  const legacy = inspect({ modules: ['tool-git-bash'] })
  assert.deepEqual(modern.layers, ['tool-pipeline'])
  assert.ok(modern.parameters.includes('gitBashExecutable') && modern.parameters.includes('gitBashEnabled'))
  assert.deepEqual(modern.parameters, legacy.parameters)
  assert.deepEqual(modern.removable, [])
  assert.deepEqual(legacy.removable, ['tool-git-bash'])
  const mixed = inspect({ modules: ['tool-config-engine'], capabilities: [{ use: 'plugin.git-bash' }] })
  assert.deepEqual(mixed.removable, ['tool-config-engine'])
  assert.ok(mixed.parameters.includes('customToolApprovalKinds'))
  const custom = inspect({ capabilities: [{ use: 'plugin.custom-tools', mode: 'disable' }], customTools: [] })
  assert.ok(custom.assets.includes('custom-tools') && custom.parameters.includes('customToolApprovalKinds'))
  assert.deepEqual(custom.removable, [])
  assert.ok(inspect({ capabilities: [{ use: 'plugin.custom-tools' }] }).assets.includes('custom-tools'))
  const implied = inspect({ capabilities: [], moduleConfigs: { 'tool-git-bash': { enabled: true } } })
  assert.deepEqual(implied.parameters, [])
})

test('能力编辑在其他入口继续时，旧保存回执只确认发起保存的草稿', () => {
  const workspace = createWorkspaceDrafts()
  const first = capabilityEditor(workspace, 'module')
  const baseline = { revision: 'old', capabilities: [], modules: [], status: [] }
  first.beginRead()(baseline)
  const original = { use: 'official.filesystem', options: {} }
  first.edit([original])
  const sent = first.beginWrite(false, t)
  const reopened = capabilityEditor(workspace, 'module')
  reopened.beginRead()(baseline)
  const current = [{ ...original, tools: ['read'] }]
  reopened.edit(current)
  const saved = { ...baseline, revision: 'saved', capabilities: [{ use: original.use }] }
  first.commit(sent, saved, { pending: true, error: 'unavailable' })
  const again = capabilityEditor(workspace, 'module')
  assert.equal(poolDirty(workspace, 'module'), true)
  assert.deepEqual(again.draft.entries, current)
  assert.equal(again.snapshot.revision, 'saved')
  assert.equal(again.draft.revision, 'saved')
  assert.equal(again.saved, false)
  assert.equal(again.publication.pending, true)
  const retry = again.beginWrite(true, t)
  assert.equal(retry.revision, 'saved')
  assert.equal(retry.capabilities, undefined)
  again.commit(retry, saved, { pending: false })
  assert.deepEqual(again.draft.entries, current)
  assert.equal(again.publication, undefined)
  const staleRead = again.beginRead()
  again.beginRead(true)({ ...baseline, revision: 'new' })
  staleRead(saved)
  assert.equal(again.snapshot.revision, 'new')
  assert.equal(poolDirty(workspace, 'module'), false)
})

test('能力编辑遇到读写失败和外部更新时保留输入，发布只重试对应的版本', () => {
  const workspace = createWorkspaceDrafts()
  const editor = capabilityEditor(workspace, 'module')
  const initial = { revision: 'old', capabilities: [], modules: [], status: [] }
  editor.beginRead()(initial)
  const row = { use: 'official.subagent', options: { modelDiscovery: 'false' } }
  editor.edit([row])
  const sent = editor.beginWrite(false, t)
  assert.deepEqual(sent.capabilities[0].with, { modelDiscovery: false })
  const latest = [{ ...row, mode: 'inherit' }]
  editor.edit(latest)
  editor.reject(sent, 'previous edit failed')
  assert.equal(editor.error, '')
  editor.beginRead(true)(undefined, 'read failed')
  assert.deepEqual(editor.draft.entries, latest)
  const inheriting = editor.beginWrite(false, t)
  assert.deepEqual(inheriting.capabilities, [{ use: row.use, mode: 'inherit' }])
  const foreign = { ...initial, revision: 'foreign', capabilities: [{ use: 'official.web' }] }
  editor.beginRead()(foreign)
  editor.commit(inheriting, { ...initial, revision: 'persisted' }, { pending: true })
  assert.equal(editor.conflict, true)
  assert.equal(editor.snapshot.revision, 'foreign')
  assert.equal(editor.beginWrite(true, t), undefined)
  assert.equal(editor.beginWrite(false, t), undefined)
  editor.edit(editor.draft.entries, true)
  const write = editor.beginWrite(false, t)
  assert.equal(write.revision, 'foreign')
  const accepted = { ...initial, revision: 'accepted', capabilities: write.capabilities }
  editor.commit(write, accepted, { pending: true })
  assert.equal(poolDirty(workspace, 'module'), false)
  editor.beginRead()(accepted)
  editor.reject(editor.beginWrite(true, t), 'publish failed')
  assert.equal(editor.publication.pending, true)
  editor.beginRead()(foreign)
  assert.equal(editor.beginWrite(true, t), undefined)
  editor.edit([{ use: 'official.filesystem', options: { readLimit: ' ' } }])
  assert.throws(() => editor.beginWrite(false, t), error => error instanceof TypeError && !/\p{Script=Han}/u.test(error.message))
  assert.equal(poolDirty(workspace, 'module'), true)
})

const tool = (id, extra = {}) => ({ id, name: id, description: '', execute: { kind: 'shell', command: '' }, ...extra })
const ok = (customTools) => ({ ok: true, value: { customTools } })
const fail = (message) => ({ ok: false, code: 'custom-tools-rejected', message })

function draftOf(moduleId) {
  const drafts = createWorkspaceDrafts()
  const draft = { tools: [], saved: [], expanded: new Set(), fields: new Map(), loaded: false, error: '', saving: false, latest: 0 }
  drafts.tools.set(moduleId, draft)
  return draft
}

function harness(request) {
  const draft = draftOf('module-a')
  const calls = []
  let declarations = 0
  const editor = createToolsEditor('module-a', draft, {
    reader: { load: () => request({ expectedModuleId: 'module-a' }) },
    request: async body => { calls.push(structuredClone(body)); return request(body) },
    isCurrent: () => true,
    changed: () => {},
    onDeclared: () => { declarations += 1 },
  })
  return { draft, editor, calls, get declarations() { return declarations } }
}

test('工具改名临时重名及换序后，未完成的字段仍归原工具且阻止保存', async () => {
  const { draft, editor, calls } = harness(() => ok([]))
  editor.mutate([tool('a'), tool('ab')])
  editor.fieldsFor(0).set('parameters', { source: '{}', text: '{', error: 'invalid' })
  editor.fieldsFor(1).set('parameters', { source: '{}', text: '{}', error: '' })
  editor.applyPatch(1, { id: 'a' })
  editor.applyPatch(1, { id: 'abc' })
  editor.mutate([...draft.tools].reverse())
  assert.equal(editor.fieldsFor(1).get('parameters').text, '{')
  assert.equal(await editor.save(), undefined)
  assert.equal(calls.length, 0)
  editor.mutate([draft.tools[0]])
  assert.equal((await editor.save()).ok, true)
})

test('tools owner：读取落地草稿，迟到应答不落地也不改状态', async () => {
  const pending = []
  const h = harness(() => new Promise(resolve => pending.push(resolve)))
  const slow = h.editor.load()
  const fast = h.editor.load()
  assert.equal(pending.length, 2, '两次读都已发出（loaded 仍为 false）')
  pending[1](ok([tool('second')]))
  assert.equal(await fast, true)
  assert.deepEqual(h.draft.tools.map(item => item.id), ['second'])
  assert.equal(h.draft.loaded, true)
  pending[0](ok([tool('first')]))
  assert.equal(await slow, false)
  assert.deepEqual(h.draft.tools.map(item => item.id), ['second'], '迟到的应答不覆盖已落地的读数')
})

test('tools owner：读期间用户改过草稿时不覆盖；读失败保草稿并写错误', async () => {
  let resolveLoad
  const draft = draftOf('module-a')
  const editor = createToolsEditor('module-a', draft, {
    reader: { load: () => new Promise(resolve => { resolveLoad = resolve }) },
    request: async () => fail('unused'),
    isCurrent: () => true,
    changed: () => {},
  })
  const loading = editor.load()
  editor.mutate([tool('mine')])
  resolveLoad(ok([tool('server')]))
  assert.equal(await loading, true)
  assert.deepEqual(draft.tools.map(item => item.id), ['mine'], '读期间的用户输入优先')

  const failing = draftOf('module-b')
  const editorB = createToolsEditor('module-b', failing, {
    reader: { load: () => Promise.resolve(fail('模块未声明')) },
    request: async () => fail('unused'),
    isCurrent: () => true,
    changed: () => {},
  })
  assert.equal(await editorB.load(), false)
  assert.equal(failing.error, '模块未声明')
  assert.deepEqual(failing.tools, [], '读失败不改草稿')
})

test('tools owner：首写拒绝保留草稿和错误，成功才刷新模块声明', async () => {
  const failing = harness(async () => fail('写失败'))
  failing.draft.tools = [tool('kept')]
  failing.draft.loaded = true
  const rejected = await failing.editor.save()
  assert.equal(rejected.ok, false)
  assert.equal(failing.declarations, 0, '首写拒绝不刷新模块声明')
  assert.equal(failing.draft.saveError, '写失败')
  assert.equal(failing.draft.error, '', '可继续编辑和保存')
  assert.deepEqual(failing.draft.tools.map(item => item.id), ['kept'], '保存失败保住草稿')
  assert.equal(failing.draft.saving, false, '保存失败也要清 saving')

  const h = harness(async (body) => ok(body.customTools === undefined ? [tool('server')] : [tool('saved')]))
  await h.editor.load()
  h.editor.mutate([tool('draft', { parameters: { '': '待编辑行', keep: 1 } })])
  h.editor.applyPatch(0, { id: 'renamed' })
  assert.equal(h.draft.tools[0].id, 'renamed', 'applyPatch 改草稿')
  const saved = await h.editor.save()
  assert.equal(saved.ok, true)
  assert.deepEqual(h.calls[0].customTools, [tool('renamed', { name: 'draft', parameters: { keep: 1 } })], '空 key 待编辑行在保存前清理')
  assert.deepEqual(h.draft.tools, h.draft.saved, '已保存的工具与持久化参数一致')
  assert.equal(h.declarations, 1)
  assert.equal(h.draft.saving, false, '保存结束清 saving')
})

test('tools owner：发布重试只发 refreshOnly，不重写工具定义', async () => {
  const h = harness(async () => ok([]))
  h.draft.loaded = true
  h.draft.publicationPending = true
  const result = await h.editor.retryPublication()
  assert.equal(result.ok, true)
  assert.deepEqual(h.calls.at(-1), { expectedModuleId: 'module-a', refreshOnly: true })
  assert.equal(h.draft.publicationPending, false)
})

test('工具保存冲突先重读并保留本地，确认采用磁盘版本后才允许新写入', async context => {
  const id = await editorBridge(context)
  const request = body => bridgeCall(t, 'customTools', { ...body, expectedModuleId: id }, id)
  const original = tool('original', { description: 'sample', output: { schema: { type: 'object', additionalProperties: true } }, execute: { kind: 'shell', command: 'echo example' } })
  const initial = await request({ customTools: [original] })
  assert.ok(initial.ok, initial.message)
  const draft = draftOf(id)
  const editor = createToolsEditor(id, draft, { reader: { load: request }, request, isCurrent: () => true, changed() {} })
  assert.ok(await editor.load(), draft.error)
  editor.applyPatch(0, { description: 'mine' })
  const other = { ...original, name: 'other' }
  const changed = await request({ expectedRevision: draft.revision, customTools: [other] })
  assert.ok(changed.ok, changed.message)
  assert.equal((await editor.save()).code, 'custom-tools-conflict')
  assert.equal(draft.tools[0].description, 'mine')
  assert.deepEqual(draft.remote?.tools, [other])
  assert.equal(await editor.save(), undefined)
  editor.useRemote()
  editor.applyPatch(0, { description: 'updated' })
  assert.equal((await editor.save()).ok, true)
  assert.deepEqual((await request()).value.customTools, [{ ...other, description: 'updated' }])
  editor.add(0)
  editor.add(0)
  assert.ok((await editor.save()).ok, draft.saveError)
  assert.equal((await request()).value.customTools.length, 3)
})

test('tools owner：保存与发布重试跨视图完成，读取与模板不抢提交序号', async () => {
  const draft = draftOf('module-a')
  let active = true
  let oldNotices = 0
  let currentNotices = 0
  let reads = 0
  let resolveRead
  let resolveWrite
  let rejectWrite
  const deps = {
    reader: { load: () => { reads += 1; return new Promise(resolve => { resolveRead = resolve }) } },
    request: () => new Promise((resolve, reject) => { resolveWrite = resolve; rejectWrite = reject }),
    isCurrent: () => active,
    changed: () => { oldNotices += 1 },
  }
  const editor = createToolsEditor('module-a', draft, deps)
  const loading = editor.load()
  editor.mutate([tool('mine', { parameters: {} })])
  const saving = editor.save()
  active = false
  draft.refresh = () => { currentNotices += 1 }
  const remounted = createToolsEditor('module-a', draft, { ...deps, isCurrent: () => true })
  const noticesBefore = oldNotices
  const reloading = remounted.load()
  const inserting = remounted.insertTemplate(tool('template'))
  resolveRead(ok([tool('stale')]))
  resolveWrite({ ok: true, value: { persisted: true, publicationPending: true, publicationError: 'publish failed' } })
  const result = await saving
  assert.equal(draft.saving, false)
  assert.equal(result.ok, true)
  assert.equal(reads, 1, '重挂不启动抢序读取')
  await reloading
  assert.equal(await inserting, 'failed')
  assert.equal(await loading, false, '保存前的在途读已失效')
  assert.deepEqual(draft.saved, [tool('mine')])
  assert.deepEqual(draft.tools, draft.saved, '空参数统一省略，失焦不会重写同一工具')
  assert.equal(await remounted.load(), true)
  assert.equal(reads, 1, '确认写入后不再补发先前失效的读取')
  assert.equal(draft.publicationPending, true)
  assert.equal(draft.publicationError, 'publish failed')
  assert.equal(oldNotices, noticesBefore, '旧视图不再收到通知')
  assert.ok(currentNotices > 0, '完成结果通知当前视图')

  const retry = editor.retryPublication()
  await remounted.load()
  assert.equal(await remounted.insertTemplate(tool('template')), 'failed')
  resolveWrite(ok([]))
  assert.equal((await retry).ok, true)
  assert.equal(draft.saving, false)
  assert.equal(draft.publicationPending, false)
  assert.equal(draft.publicationError, undefined)

  for (const rejected of [false, true]) {
    editor.mutate([tool('kept')])
    const attempt = editor.save()
    if (rejected) rejectWrite(new Error('transport failed'))
    else resolveWrite(fail('write failed'))
    if (rejected) await assert.rejects(attempt, /transport failed/)
    else assert.equal((await attempt).ok, false)
    assert.equal(draft.saving, false, '失败与 rejection 均释放 busy')
    assert.deepEqual(draft.tools, [tool('kept')])
    assert.deepEqual(draft.saved, [tool('mine')], '失败不推进基线')
  }
})
