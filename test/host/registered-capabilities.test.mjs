import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import NodePtcRuntime from '@deepseek-ai/dsh-ptc-runtime-node'
import LocalSandboxProvider from '@deepseek-ai/dsh-sandbox-local'
import { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import { createScope } from '@deepseek-ai/dsh-scope'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as Native from '@deepseek-ai/dsh-tool-registry-native'
import Tools from '@deepseek-ai/dsh-tools'
import { effectiveModuleParams, resolveModuleFacts, resolveModuleParams } from '../../src/host/module-params.ts'
import { buildParamOverrides, paramSnapshot, readParamOverridesPatch } from '../../src/client/data/param-overrides.ts'
import { modelRequestRules } from '../../src/host/prompt-configs.ts'
import { prepareCapabilities, selectCapabilities } from '../../src/runtime/capabilities/prepare-providers.ts'
import { appendMemoryLedger, clearLedgerIndex, closeMemoryLedger, readMemoryLedger } from '../../src/host/memory-ledger.ts'
import { registerDataTools } from '../../src/runtime/module-data-tools.ts'
import { resolveModuleToolTarget } from '../../src/runtime/module-tool-target.ts'
import { idlePublication, fakeReq, fakeRes, isolatedHome, makeHostContext, tempDir } from '../fixtures/host-harness.mjs'

const resolvePeer = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-agent-loop'))
const peer = name => import(pathToFileURL(resolvePeer.resolve('@deepseek-ai/dsh-' + name)).href)

async function harness(t, native = true) {
  const root = new Context()
  t.after(() => root.fiber.dispose())
  for (const plugin of [MemorySessionDataService, SessionProjections, SystemPrompt, Tools]) await root.use(plugin)
  if (native) await root.use(Native)
  const key = {}
  const { ctx } = createScope(root, key)
  const states = []
  const mount = async driver => {
    const fiber = ctx.use({ inject: driver.services, apply: scope => driver.apply(scope, driver.config,
      { agent: key, report: state => { states.push(state) } }) })
    await fiber
    return { dispose: fiber.dispose }
  }
  return { root, ctx, key, states, mount }
}

test('账本按模块分类和结构化数据分页，修订、失效与收口更新检索及交接', async t => {
  const { root, ctx, key: agent } = await harness(t)
  const modules = tempDir('pt-ledger-'), dir = join(modules, 'alice')
  mkdirSync(dir)
  Object.assign(agent, { ctx, id: 'user', session: { id: 'session-a', header: {}, snapshotEvents: () => [], append: () => ({}) } })
  registerDataTools(ctx, { target: (exec, id) => resolveModuleToolTarget(exec, modules, () => ['alice'], id) })
  await t.waitFor(() => assert.ok(root.tools.get('read_data', agent)))
  let n = 0
  const call = async args => (await root.tools.execute({ agent, signal: new AbortController().signal, calls: [{
    type: 'tool-call', id: 'ledger-' + ++n, name: ['append', 'close'].includes(args.action) ? 'write_data' : 'read_data', arguments: JSON.stringify({ moduleId: 'alice', ...args }),
  }] })).results[0].result
  const ok = async args => {
    const result = await call(args)
    assert.equal(result.isError, false, JSON.stringify(result))
    return result.value
  }
  const list = args => ok({ action: 'list', ...args })
  const write = { action: 'append', type: '发布', ref: '评审纪要' }
  await ok({ ...write, type: '检查', text: '部署前检查' })
  await ok({ ...write, text: '使用本地包', data: { topic: '部署' }, handoff: true })
  const data = { topic: '部署', reason: '缺少签名', revisit: ['可验签时重议', 2] }
  await ok({ ...write, text: '拒绝在线安装', data, pending: true })
  const query = { query: '部署', limit: 1 }
  const page = await list(query)
  assert.equal(page.total, 3)
  assert.deepEqual(page.entries[0].data, data)
  assert.equal(page.entries[0].ref, write.ref)
  assert.equal((await call({ action: 'list', ...query, query: '安装', cursor: page.nextCursor })).isError, true)
  const older = await list({ ...query, cursor: page.nextCursor })
  assert.equal(older.entries[0].text, '使用本地包')
  assert.equal((await list({ ...query, cursor: older.nextCursor })).entries[0].type, '检查')
  assert.equal((await list({ type: '发布' })).total, 2)
  assert.equal((await list({ view: 'pending' })).total, 1)
  const targetId = page.entries[0].id
  assert.equal((await ok({ action: 'resume' })).total, 2)
  assert.deepEqual((await ok({ action: 'detail', targetId })).entry.data, data)
  agent.session = { ...agent.session, id: 'session-b' }
  const closed = await ok({ action: 'close', targetId, outcome: '已核实', reason: '补齐签名' })
  assert.equal(closed.entry.by, 'session-b')
  assert.equal((await list({ view: 'pending' })).total, 0)
  const original = older.entries[0]
  await ok({ ...write, text: '离线包', data: { location: 'dist/v2.zip' }, targetId: original.id })
  const updated = (await list({ targetId: original.id })).entries[0]
  assert.ok(updated.supersededBy)
  const latest = (await list({ targetId: updated.supersededBy })).entries[0]
  assert.equal(latest.targetId, original.id)
  assert.equal((await ok({ action: 'resume' })).total, 0)
  const recall = () => ok({ action: 'recall', query: 'V2.zip' })
  assert.equal((await recall()).entries[0].id, latest.id)
  await ok({ ...write, invalidate: true, targetId: latest.id, text: '制品已撤回' })
  assert.equal((await recall()).total, 0)
  const { invalidatedBy } = (await list({ targetId: latest.id })).entries[0]
  assert.ok(invalidatedBy)
  assert.equal((await list({ targetId: invalidatedBy })).entries[0].text, '制品已撤回')
  for (const args of [write, { ...write, invalidate: true, text: '无目标' }, { ...write, text: '重复', targetId: original.id },
    { ...write, text: '更改', targetId: '0'.repeat(64) }, { action: 'list', data }]) {
    assert.equal((await call(args)).isError, true)
  }
  const { closedBy } = (await list({ targetId })).entries[0]
  assert.equal((await ok({ action: 'recall', query: '补齐签名' })).total, 1)
  await ok({ ...write, type: 'close', targetId: closedBy, text: '签名已补发' })
  clearLedgerIndex()
  assert.equal((await ok({ action: 'recall', query: '补齐签名' })).total, 0)
  assert.equal((await ok({ action: 'recall', query: '签名已补发' })).total, 1)
  assert.equal((await list({ view: 'pending' })).total, 0)
  assert.equal((await list({})).total, 7)
})

test('账本重放按操作去重，作废收口结论后原事项保持收口', () => {
  const dir = join(tempDir('pt-revision-'), 'alice')
  mkdirSync(dir)
  const origin = { operation: 'first', sessionId: 'a', rootSessionId: 'a', seq: 1, time: 1, version: '1' }
  const caller = { sessionId: 'a' }
  const input = { type: 'invalidate', text: '部署', pending: true, data: { topic: '部署' } }
  const first = appendMemoryLedger(dir, input, { ...caller, origin })
  assert.equal(first.appended, true)
  assert.deepEqual(appendMemoryLedger(dir, input, { ...caller, origin }), { ...first, appended: false })
  assert.throws(() => appendMemoryLedger(dir, { ...input, data: { topic: '其他' } }, { ...caller, origin }))
  assert.throws(() => appendMemoryLedger(dir, input, { sessionId: 'b', origin }))
  const close = { targetId: first.entry.id, outcome: '已完成', reason: '已部署' }
  const closed = closeMemoryLedger(dir, close, caller)
  assert.deepEqual(closeMemoryLedger(dir, close, caller), { ...closed, appended: false })
  const revoke = { type: '修正', targetId: closed.entry.id, invalidate: true, text: '结果误报' }
  const invalidated = appendMemoryLedger(dir, revoke, caller)
  clearLedgerIndex()
  const history = readMemoryLedger(dir).entries
  assert.equal(history[0].closedBy, closed.entry.id)
  assert.equal(history[1].invalidatedBy, invalidated.entry.id)
  assert.equal(readMemoryLedger(dir, { view: 'pending' }).total, 0)
  assert.throws(() => appendMemoryLedger(dir, revoke, caller))
})

test('模块能力声明独立生效，未知驱动和越界工具在装配前拒绝', async () => {
  const facts = resolveModuleFacts({ id: 'fixture', capabilities: [{ use: 'plugin.unlock-tools' }] }, {})
  assert.deepEqual(facts.effectiveModules, ['unlock-tools'])
  const spec = { id: 'fixture', capabilities: [{ use: 'plugin.memory-maintenance', with: { assistedTimeoutMs: 500 } }] }
  const prepared = await prepareCapabilities(selectCapabilities(spec, resolveModuleFacts(spec, {}), []))
  assert.equal(prepared.find(row => row.id === 'memory-maintenance').config.assistedTimeoutMs, 500)
  for (const entry of [
    { use: '../external' },
    { use: 'plugin.custom-tools', with: { requireApproval: 'shell' } },
    { use: 'plugin.custom-tools', with: { requireApproval: ['process'] } },
    { use: 'plugin.presentation', with: { mode: 'external' } },
    { use: 'plugin.git-bash', with: { timeoutMs: 'oops' } },
    { use: 'plugin.git-bash', with: { bashPath: 'custom' } },
    { use: 'plugin.instruction-hint', with: { includeSubagents: 'false' } },
    { use: 'plugin.instruction-hint', with: { promoteOn: 'invalid' } },
    { use: 'plugin.retrieval', with: { sessions: ['history'] } },
    { use: 'plugin.generation-recovery', with: { mainRecoveryLimit: 1001 } },
    { use: 'plugin.memory-maintenance', with: { pressureThresholds: [0.4, 0.2, 0.7] } },
    { use: 'plugin.memory-maintenance', with: { assistedTimeoutMs: 20001 } },
    { use: 'plugin.memory-maintenance', with: { assistedTimeoutTypo: 1 } },
    { use: 'plugin.retrieval', with: { assistedOutputTokens: 100 } },
    { use: 'official.filesystem', tools: ['pwsh'] },
    { use: 'official.subagent', with: { agentOptions: { provider: 'external' } } },
    { use: 'official.filesystem', tools: ['read'], with: { write: true } },
  ]) assert.throws(() => resolveModuleFacts({ id: 'fixture', capabilities: [entry] }, {}), TypeError)
})

test('显式能力遵守模块参数与共享层参数，按受众使用各自的工具呈现配置', async () => {
  const spec = {
    id: 'fixture',
    globalParams: { instructionHint: false },
    layerSettings: { 'tool-pipeline': { presentAsEnabled: false } },
    capabilities: [
      { use: 'plugin.instruction-hint', with: { messageTemplate: 'hint', includeSubagents: false } },
      { use: 'plugin.presentation', audience: 'main', with: { mode: 'native' } },
      { use: 'plugin.presentation', audience: 'subagent', with: { mode: 'ptc' } },
    ],
  }
  const params = resolveModuleParams(spec)
  const facts = resolveModuleFacts(spec, params)
  const providers = await prepareCapabilities(selectCapabilities(spec, facts, []))
  assert.deepEqual(providers.map(row => row.config.enabled), [false, false, false])
  assert.deepEqual(providers.slice(1).map(row => row.config.mode), ['native', 'ptc'])
  assert.equal(facts.effectiveConfigs['present-as'].mode, 'native')
  assert.equal(facts.effectiveConfigs['instruction-hint'].includeSubagents, false)
  const effective = effectiveModuleParams(params, facts)
  assert.equal(effective.mainToolMode, 'native')
  assert.equal(effective.subagentToolMode, 'ptc')
  assert.equal(effective.instructionHint, false)
})

test('工作台只保存用户修改的参数，清空值时保留其他字段的能力覆盖来源', () => {
  const spec = {
    id: 'fixture',
    layerSettings: { 'tool-pipeline': { ptcMainMode: 'ptc', ptcSubagentMode: 'native', customToolRequireApproval: ['shell'] } },
    capabilities: [{ use: 'plugin.presentation', with: { mainMode: 'native' } }],
  }
  const params = resolveModuleParams(spec)
  const effective = effectiveModuleParams(params, resolveModuleFacts(spec, params))
  const baseline = paramSnapshot(readParamOverridesPatch(effective))
  assert.equal(baseline.mainToolMode, 'native')
  const edited = { ...baseline, subagentToolMode: '', customToolApprovalKinds: '' }
  assert.deepEqual(buildParamOverrides(edited, baseline), {
    subagentToolMode: '', customToolApprovalKinds: [],
  })
})

async function prepare(declaration) {
  const spec = { id: 'fixture', capabilities: [declaration] }
  return prepareCapabilities(selectCapabilities(spec, resolveModuleFacts(spec, {}), []))
}

test('官方工具在缺失的作用域补齐，释放后还原，继承时保持定义身份且不绕过限制', async t => {
  const { root, ctx, key, states, mount } = await harness(t)
  const declaration = { use: 'official.todo' }
  const [todo] = await prepare(declaration)
  declaration.mode = 'disable'
  const owner = await mount(todo)
  assert.ok(root.tools.get('todo_write', key))
  assert.equal(states.at(-1), 'mounted')
  await owner.dispose()
  assert.equal(root.tools.get('todo_write', key), undefined)
  const preset = await peer('tool-todo')
  const global = root.use(preset, { allowParallelInProgress: true })
  await global
  const inherited = root.tools.get('todo_write')
  assert.ok(inherited)
  const reused = await mount(todo)
  assert.equal(states.at(-1), 'inherited')
  assert.equal(root.tools.get('todo_write', key), inherited)
  await global.dispose()
  await t.waitFor(() => assert.equal(states.at(-1), 'mounted'))
  assert.notEqual(root.tools.get('todo_write', key), inherited)
  await reused.dispose()
  await root.use(preset, { allowParallelInProgress: true })
  ctx.get('tools').restrict({ deny: ['todo_write'] })
  await mount(todo)
  assert.equal(root.tools.get('todo_write', key), undefined)
  assert.equal(states.at(-1), 'conflict')
})

test('同名适配器替换使跨作用域共享的 TUI 目录失效，晚到的旧查询也返回新目录', async t => {
  const { default: Llm, LlmAdapter } = await import('@deepseek-ai/dsh-llm')
  const { invalidateModelCatalog, listAdvertisedModels } = await import('../../src/runtime/models.ts')
  const root = new Context()
  t.after(() => root.fiber.dispose())
  await root.use(Llm)
  let scope, version = 'first', probes = 0
  await root.inject(['llm'], ctx => { scope = ctx })
  root.on('llm/adapters-updated', () => invalidateModelCatalog(root))
  const delayed = Promise.withResolvers()
  class Local extends LlmAdapter {
    async listModels(provider) {
      probes++
      const id = version
      if (id === 'old') await delayed.promise
      return [{ provider, id, name: id }]
    }
  }
  const registration = root.llm.registerAdapter(['sample'], new Local())
  assert.deepEqual(await listAdvertisedModels(scope), { sample: ['first'] })
  version = 'old'
  registration.replace(['sample'])
  const late = listAdvertisedModels(scope)
  const concurrent = listAdvertisedModels(root)
  version = 'new'
  registration.replace(['sample'])
  assert.deepEqual(await listAdvertisedModels(scope), { sample: ['new'] })
  delayed.resolve()
  for (const result of await Promise.all([late, concurrent])) assert.deepEqual(result, { sample: ['new'] })
  assert.deepEqual(await listAdvertisedModels(root), { sample: ['new'] })
  assert.equal(probes, 3)
})

test('工作台创建首条规则和组合引用时，旧版本不能停用来源或覆盖目标', async t => {
  const { moduleRoot } = isolatedHome('pt-compose-')
  mkdirSync(moduleRoot, { recursive: true })
  const { registerSettingsBridge } = await import('../../src/runtime/settings-bridge.ts')
  const { BRIDGE_ENDPOINTS, SETTINGS_BRIDGE_PREFIX } = await import('../../src/shared/bridge-contract.ts')
  const { resolveRequestedModuleDir, enabledModuleIds } = await import('../../src/host/config-store.ts')
  const { ctx, handlers } = makeHostContext({ effect: run => t.after(run()) })
  registerSettingsBridge(ctx, { ...idlePublication, moduleDirectory: id => resolveRequestedModuleDir(moduleRoot, id) })
  const call = async (endpoint, body, id) => {
    const res = fakeRes()
    await handlers.get(SETTINGS_BRIDGE_PREFIX + BRIDGE_ENDPOINTS[endpoint])(fakeReq({ body, headers: id ? { 'x-module-id': id } : {} }), res)
    return { status: res.status, ...JSON.parse(res.body) }
  }
  const rule = { id: 'first', enabled: true, then: [{ id: 'inject', kind: 'inject-text', config: { text: 'A' } }] }
  assert.equal((await call('createPersonalRule', { rule: { ...rule, then: [] } })).ok, false)
  const { id, createdRuleId } = (await call('createPersonalRule', { rule })).value
  assert.equal(createdRuleId, rule.id)
  const resources = async owner => (await call('moduleResources', {}, owner)).value
  const before = await resources(id)
  const ref = { kind: 'rule', moduleId: id, ruleId: rule.id }
  const compose = revision => call('composeModule', { name: '组合', resourceRefs: [ref],
    disableDirect: [{ moduleId: id, ruleId: rule.id }], sourceRevisions: { [id]: revision } })
  const second = { ...rule, id: 'second', group: 'level', exclusive: true }
  assert.equal((await call('createPersonalRule', { rule: second })).status, 409)
  assert.equal((await call('rules', { createRule: second }, id)).value.createdRuleId, second.id)
  assert.equal((await compose(before.revision)).status, 409)
  const switches = async () => Object.fromEntries((await call('rules', {}, id)).value.rules.map(item => [item.id, item.enabled]))
  assert.deepEqual(await switches(), { first: true, second: true })
  const { id: target } = (await compose((await resources(id)).revision)).value
  assert.ok(enabledModuleIds(moduleRoot).includes(target))
  assert.deepEqual(await switches(), { first: false, second: true })
  const group = await resources(target)
  assert.deepEqual(group.resourceRefs, [ref])
  assert.ok(!group.resources.some(item => item.ref.kind === 'rule'))
  const update = resourceRefs => call('composeModule', { expectedRevision: group.revision, resourceRefs }, target)
  const disabled = [{ ...ref, enabled: false }]
  assert.equal((await update(disabled)).status, 200)
  assert.equal((await update([])).status, 409)
  assert.deepEqual((await resources(target)).resourceRefs, disabled)
  const alternative = { ...second, id: 'alternative', enabled: false }
  assert.equal((await call('rules', { createRule: alternative }, id)).status, 200)
  const conflict = await call('composeModule', { name: '冲突组合', sourceRevisions: { [id]: (await resources(id)).revision },
    resourceRefs: [second, alternative].map(item => ({ ...ref, ruleId: item.id })),
    disableDirect: [{ moduleId: id, ruleId: second.id }] })
  assert.equal(conflict.status, 409)
  assert.deepEqual(await switches(), { first: false, second: true, alternative: false })
  assert.deepEqual(enabledModuleIds(moduleRoot), [target])
})

test('三个工作台入口共用恢复刷新，首屏与恢复都不发起模型发现', async t => {
  const { moduleRoot } = isolatedHome('pt-resume-')
  mkdirSync(moduleRoot, { recursive: true })
  const { registerSettingsBridge } = await import('../../src/runtime/settings-bridge.ts')
  const { createPromptToolStore } = await import('../../src/client/data/use-prompt-tool-store.ts')
  const { BRIDGE_ENDPOINTS } = await import('../../src/shared/bridge-contract.ts')
  const resume = Promise.withResolvers()
  let probes = 0, reads = 0, policies = 0
  const llm = { listProviders() { probes++; return [] } }
  const { ctx, handlers } = makeHostContext({ get: name => name === 'llm' ? llm : undefined, effect: run => t.after(run()) })
  registerSettingsBridge(ctx, { ...idlePublication })
  globalThis.document = { visibilityState: 'visible' }
  t.after(() => { delete globalThis.document })
  t.mock.method(globalThis, 'fetch', async (path, { body, headers }) => {
    const res = fakeRes()
    await handlers.get(path)(fakeReq({ raw: body, headers }), res)
    if (path.endsWith(BRIDGE_ENDPOINTS.meta)) { reads++; await resume.promise }
    if (path.endsWith(BRIDGE_ENDPOINTS.instructionsPolicy)) policies++
    return new Response(res.body, { status: res.status })
  })
  const owner = createPromptToolStore({ isConnected: () => true }, key => key)
  t.after(owner.dispose)
  await Promise.all(['a', 'b', 'c'].map(id => owner.getSnapshot().openWorkspace(id)))
  assert.ok(owner.getSnapshot().meta.layers.length)
  assert.equal(probes, 0)
  const tick = () => new Promise(resolve => setImmediate(resolve))
  await tick()
  policies = 0
  for (let i = 0; i < 3; i++) {
    owner.connectionReset()
    owner.visibilityChanged()
    await tick()
  }
  assert.deepEqual([probes, reads, policies], [0, 1, 1])
  resume.resolve()
  await tick()
  assert.deepEqual([probes, reads, policies], [0, 2, 2])
})

test('旧模型字段不能在请求阶段改变已选路由，保留采样参数并提示宿主授权入口', async () => {
  const warnings = []
  const params = {
    modelProvider: 'other', modelName: 'model', modelReasoningEffort: 'high', modelTemperature: '0.3',
    subagentModelProvider: 'other', subagentModelName: 'child', subagentReasoningEffort: 'low', subagentMaxTokens: '200',
  }
  const rules = modelRequestRules(params, warnings)
  assert.deepEqual(rules.map(rule => rule.then[0].patch), [{ temperature: 0.3 }, { maxTokens: 200 }])
  const facts = resolveModuleFacts({ id: 'fixture', capabilities: [] }, params)
  assert.ok(facts.effectiveConfigs)
  assert.equal(facts.effectiveConfigs['tool-subagent'], undefined)
  assert.equal(warnings.length, 2)
})

test('官方委派工具跟随真实提供者，选模和发现分别生效，卸载恢复原状', async t => {
  const { root, key, states, mount } = await harness(t)
  for (const name of ['fs-local', 'working-directory']) await root.use((await peer(name)).default)
  const [driver] = await prepare({ use: 'official.subagent', with: { modelSelection: true, modelDiscovery: true } })
  const owner = await mount(driver)
  assert.equal(states.at(-1), 'waiting')
  assert.equal(root.tools.get('list_subagent_models', key), undefined)
  const service = root.use((await peer('subagent')).default)
  await service
  await t.waitFor(() => assert.ok(root.tools.get('list_subagent_models', key)))
  assert.equal(root.tools.get('subagent', key), undefined)
  const provider = root.use(Spawn, { providerName: 'spawn' })
  await provider
  assert.equal(states.at(-1), 'mounted')
  const tool = root.tools.get('subagent', key)
  assert.equal(tool.parameters.properties.model.type, 'string')
  assert.equal(tool.parameters.properties.provider.type, 'string')
  await provider.dispose()
  assert.equal(root.tools.get('subagent', key), undefined)
  await service.dispose()
  assert.equal(root.tools.get('list_subagent_models', key), undefined)
  assert.equal(states.at(-1), 'waiting')
  await owner.dispose()
})

test('呈现模式复用 Native，显式切换 PTC 后撤回，并可重选 Native', async t => {
  const { root, key, states, mount: register } = await harness(t)
  for (const plugin of [(await peer('fs-local')).default, LocalSubprocessRuntime, LocalSandboxProvider]) await root.use(plugin)
  await root.use(SandboxPolicyService, { workspaceRoot: tmpdir() })
  const mount = async mode => {
    const [driver] = await prepare({ use: 'plugin.presentation', mode: 'override', with: { mode } })
    return register(driver)
  }
  const inherited = await mount('native')
  assert.equal(states.at(-1), 'inherited')
  await inherited.dispose()
  assert.deepEqual(root.tools.getAll(key), [])
  const ptc = await mount('ptc')
  assert.equal(states.at(-1), 'waiting')
  const runtime = root.use(NodePtcRuntime)
  await runtime
  await t.waitFor(() => assert.equal(states.at(-1), 'mounted'))
  assert.ok(root.tools.get('run_code', key))
  await runtime.dispose()
  assert.equal(states.at(-1), 'waiting')
  await root.use(NodePtcRuntime)
  await t.waitFor(() => assert.equal(states.at(-1), 'mounted'))
  assert.ok(root.tools.get('run_code', key))
  await ptc.dispose()
  assert.throws(() => root.tools.getAll(key), { code: 'TOOL_REGISTRY_UNAVAILABLE' })
  const restored = await mount('native')
  assert.equal(states.at(-1), 'mounted')
  assert.deepEqual(root.tools.getAll(key), [])
  await restored.dispose()
  const again = await mount('ptc')
  assert.ok(root.tools.get('run_code', key))
  await again.dispose()
  await mount('native')
  assert.deepEqual(root.tools.getAll(key), [])
})

test('工具根晚到时补挂，根卸载期间暂停，重选后不重复注册', async t => {
  const { root, key, states, mount } = await harness(t, false)
  const [driver] = await prepare({ use: 'official.todo' })
  await mount(driver)
  assert.equal(states.at(-1), 'waiting')
  const owner = root.use(Native)
  await owner
  await t.waitFor(() => assert.equal(states.at(-1), 'mounted'))
  const tool = root.tools.get('todo_write', key)
  assert.ok(tool)
  assert.equal(states.at(-1), 'mounted')
  await owner.dispose()
  assert.equal(states.at(-1), 'waiting')
  await root.use(Native)
  assert.equal(root.tools.get('todo_write', key), tool)
  assert.equal(states.at(-1), 'mounted')
})

test('委派工具共用预设提供的模型发现，原提供者卸载后接管并释放', async t => {
  const { root, key, states, mount } = await harness(t)
  for (const name of ['fs-local', 'working-directory', 'subagent']) await root.use((await peer(name)).default)
  await root.use(Spawn, { providerName: 'spawn' })
  const preset = root.use(await peer('tool-subagent'), {
    provider: 'spawn', toolName: 'preset_delegate', modelDiscovery: true,
  })
  await preset
  const discovery = () => root.tools.get('list_subagent_models', key)
  const original = discovery()
  assert.ok(original)
  const [driver] = await prepare({ use: 'official.subagent', with: { modelSelection: true, modelDiscovery: true } })
  const owner = await mount(driver)
  assert.equal(states.at(-1), 'mounted')
  assert.ok(root.tools.get('subagent', key)?.parameters.properties.model)
  assert.equal(discovery(), original)
  await preset.dispose()
  await t.waitFor(() => assert.ok(discovery() && discovery() !== original && root.tools.get('subagent', key)))
  assert.equal(states.at(-1), 'mounted')
  await owner.dispose()
  assert.equal(discovery(), undefined)
})

test('延迟激活的预设沿用官方默认工具名，不能用同名委派工具覆盖选模限制', async t => {
  const { root, key, states, mount } = await harness(t)
  for (const name of ['fs-local', 'working-directory', 'subagent']) await root.use((await peer(name)).default)
  await root.use(await peer('tool-subagent'), { provider: 'spawn' })
  const [driver] = await prepare({ use: 'official.subagent', with: { modelSelection: true } })
  await mount(driver)
  assert.equal(states.at(-1), 'waiting')
  await root.use(Spawn, { providerName: 'spawn' })
  assert.equal(root.tools.get('subagent', key), root.tools.get('subagent'))
  assert.equal(states.at(-1), 'conflict')
})
