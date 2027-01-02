import SessionProjections from '@deepseek-ai/dsh-session-projection'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, symbols } from '@deepseek-ai/cordis'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Agents from '@deepseek-ai/dsh-agent'
import { Peer } from '@deepseek-ai/dsh-client-connection'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import Loop from '@deepseek-ai/dsh-agent-loop'
import Llm, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import LocalSandboxProvider from '@deepseek-ai/dsh-sandbox-local'
import { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import NodePtcRuntime from '@deepseek-ai/dsh-ptc-runtime-node'
import { AgentToolRegistry, ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { installRegistryRoots } from '../../src/engine/tool-registry-root.ts'
import { ptcDisableNodeApiState } from '../../src/engine/ptc-disable-node-api.ts'
import { apply as mountCustomTools } from '../../src/engine/tool-config-engine.ts'
import { executableToolDefinition } from '../../src/engine/tool-scope.ts'
import Tools, { JsonSchemaError } from '@deepseek-ai/dsh-tools'
import * as native from '@deepseek-ai/dsh-tool-registry-native'
import * as ptc from '@deepseek-ai/dsh-tool-registry-ptc'
import { createDiscoveryRegistry } from '../../src/engine/discovery.ts'
import { registerAction } from '../../src/engine/actions/index.ts'
import { idlePublication, isolatedHome } from '../fixtures/host-harness.mjs'
import { BRIDGE_ENDPOINTS, SETTINGS_BRIDGE_PREFIX } from '../../src/shared/bridge-contract.ts'
import { registerSettingsBridge } from '../../src/runtime/settings-bridge.ts'

const { home, moduleRoot } = isolatedHome('pt-tool-step-')
const { createAgentAssembly } = await import('../../src/runtime/agent-assembly.ts')
const { installPreStepCoordinator } = await import('../../src/runtime/pre-step-coordinator.ts')
const { commitModuleDefinition, loadModuleDefinition, restoreModuleRules } = await import('../../src/host/module-slices.ts')

async function harness(t, rules = [{ id: 'narrow', then: [{ id: 'allow', kind: 'tool-visibility', allow: ['keep'] }] }], modules = ['rule-engine']) {
  const modulesDirectory = mkdtempSync(join(home, 'step-modules-'))
  const root = new Context()
  await root.use(MemorySessionDataService)
  await root.use(SessionProjections)
  await root.use(SystemPrompt)
  await root.use(Tools)
  await root.use(native)
  installPreStepCoordinator(root)
  const rawTools = root.get('tools')
  root.provide('llm', {})
  root.provide('promptToolDiscovery', createDiscoveryRegistry())
  const agents = []
  root.provide('agents', { list: () => agents })
  const id = 'step-surface'
  const dir = join(modulesDirectory, id)
  mkdirSync(dir)
  const definition = rows => JSON.stringify({ id, name: id, modules: rows, rules })
  writeFileSync(join(dir, 'module.yml'), definition(modules))
  restoreModuleRules(dir)
  const write = (rows = modules) => commitModuleDefinition(loadModuleDefinition(dir), definition(rows))
  const warnings = []
  const runtime = createAgentAssembly(root, { moduleRoot: modulesDirectory, enabledModules: () => [id], warn: error => warnings.push(String(error)) })
  t.after(async () => { await runtime.dispose(); await root.fiber.dispose() })
  const agent = { id: 'step-agent', options: { model: 'next' }, model: { current: () => ({ model: 'next' }) },
    session: { id: 'step-agent', header: {}, snapshotEvents: () => [], append() {} } }
  agent.ctx = createScope(root, agent).ctx
  agents.push(agent)
  await root.serial(scopeTarget(agent, agent), 'agent/created', { agent, source: 'startup' })
  let calls = 0
  const registrations = new Map()
  const provider = new AgentToolRegistry()
  root.tools.include(provider)
  for (const name of ['keep', 'hidden', 'unavailable']) registrations.set(name, provider.register({ name, description: name,
    parameters: { type: 'object', properties: {} }, output: { schema: { type: 'object' }, render: () => [] },
    execute: () => { calls++; return { name } },
  }))
  provider.set(agent, ['keep', 'hidden'])
  let services
  await agent.ctx.use({ inject: ['tools', 'systemPrompt'], apply(ctx) { services = { tools: ctx.tools, get prompt() { return ctx.systemPrompt } } } })
  const signal = new AbortController().signal
  const context = { agent, scope: agent, signal, modelSelection: { model: 'deepseek-pro' } }
  const execute = (toolStep, name = 'keep', tools = services.tools) => tools.execute({ agent, signal, toolStep,
    calls: [{ type: 'tool-call', id: 'call', name, arguments: '{}' }],
  })
  return { root, rawTools, runtime, agent, services, context, execute, write, warnings, registrations, count: () => calls }
}

test('Native 已捕获步骤不接受模块刷新期间新增的工具，下一步可执行', async t => {
  const h = await harness(t, [{ id: 'surface', then: [{ id: 'allow', kind: 'tool-visibility', allow: ['keep', 'fresh'] }] }])
  let eagerCalls = 0
  for (const name of ['mcp__eager__label', 'mcp__eager__load_tools']) h.root.tools.register({
    name, description: 'Ordinary eager MCP tool', parameters: { type: 'object', properties: {} },
    ...(name.endsWith('__load_tools') ? { guidance: { section: 'mcp:eager:tools', order: 'MCP_SERVERS', text: 'Fixture' } } : {}),
    output: { schema: { type: 'number' }, render: () => [] }, execute: async () => ++eagerCalls,
  })
  const step = ToolStep.capture(h.rawTools, h.agent)
  let freshCalls = 0
  h.root.provide('pt-module-rule-tools', { mount: ctx => ctx.tools.register({
    name: 'fresh', description: 'Read fixture label', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'number' }, render: () => [] },
    execute: async () => ++freshCalls,
  }) })
  h.write(['rule-engine', 'module-rule-tools'])
  h.runtime.schedule('step-surface')
  const result = await h.services.prompt.assemble({ ...h.context, toolStep: step })
  assert.deepEqual(result.tools.map(tool => tool.name), ['keep'])
  assert.deepEqual((await h.execute(step)).results[0].result.value, { name: 'keep' })
  for (const name of ['hidden', 'unavailable', 'mcp__eager__label', 'mcp__eager__load_tools']) {
    assert.equal((await h.execute(step, name)).results[0].result.isError, true)
  }
  assert.equal(eagerCalls, 0)
  assert.equal((await h.execute(step, 'fresh')).results[0].result.isError, true)
  assert.equal(freshCalls, 0)
  const next = ToolStep.capture(h.rawTools, h.agent)
  const refreshed = await h.services.prompt.assemble({ ...h.context, toolStep: next })
  assert.deepEqual(refreshed.tools.map(tool => tool.name).sort(), ['fresh', 'keep'])
  assert.equal((await h.execute(next, 'fresh')).results[0].result.value, 1)
  assert.equal(await h.services.prompt.assemble({ ...h.context, toolStep: step }), result)
  h.registrations.get('keep')()
  assert.equal((await h.execute(step)).results[0].result.isError, true)
  assert.equal(h.count(), 1)
})

test('自定义委派按当前注册解析同名目标，参数遵守宿主对象契约', async t => {
  const h = await harness(t, [])
  const alias = { id: 'lookup', name: 'lookup', description: 'Lookup',
    output: { schema: { type: 'object', additionalProperties: true } },
    execute: { kind: 'delegate', tool: 'session_var' } }
  assert.throws(() => mountCustomTools(h.root, { tools: [{ ...alias,
    parameters: { type: 'object', required: ['missing'], properties: {} },
  }] }), JsonSchemaError)
  h.root.tools.register({ name: 'session_var', description: 'Registered target',
    parameters: { type: 'object' }, output: { schema: { type: 'string' }, render: () => [] },
    execute: () => 'current',
  })
  mountCustomTools(h.root, { tools: [alias] })
  const step = ToolStep.capture(h.rawTools, h.agent)
  await h.services.prompt.assemble({ ...h.context, toolStep: step })
  assert.deepEqual((await h.execute(step, 'lookup')).results[0].result.value, { ok: true, value: 'current' })
})

test('独立动作按作用域裁剪预览并拒绝实际执行', async t => {
  const h = await harness(t, [])
  const service = h.root.get('systemPrompt')
  const release = registerAction(h.agent.ctx, { kind: 'tool-visibility', deny: ['hidden'] }, { when: () => true })
  const preview = await service.assemble({ scope: h.agent, agent: h.agent })
  assert.deepEqual(preview.tools.map(t => t.name), ['keep'])
  assert.equal((await h.execute(undefined, 'hidden')).results[0].result.isError, true)
  release()
  assert.equal((await h.execute(undefined, 'hidden')).results[0].result.isError, false)
})

async function bridgeReader(root, endpoint) {
  await root.use(WebServer, { host: '127.0.0.1', port: 0 })
  const peer = new Peer(root, { principal: { kind: 'owner' } })
  root.on('webserver/authorize', () => ({ kind: 'allow', peer }))
  await root.use({ apply(ctx) { registerSettingsBridge(ctx, { ...idlePublication }) } })
  return async body => {
    const response = await fetch('http://127.0.0.1:' + root.webServer.port + SETTINGS_BRIDGE_PREFIX + endpoint,
      { method: 'POST', body: JSON.stringify(body) })
    assert.equal(response.status, 200)
    return (await response.json()).value
  }
}

test('系统段预览保留替换前的原文，只向当前会话提供其已注册的段', async t => {
  const { startRuleAgent } = await import('../fixtures/live-rule-agent.mjs')
  const { compileRules } = await import('../../src/engine/rule-spec.ts')
  const { ctx, agent, runtime } = await startRuleAgent(t, home)
  const read = await bridgeReader(ctx, BRIDGE_ENDPOINTS.systemSections)
  const name = 'fixture-section', sessionId = agent.session.id
  ctx.systemPrompt.section({ name, order: 0, text: 'GLOBAL' })
  const local = agent.ctx.use({ inject: ['systemPrompt'], apply(scope) {
    scope.systemPrompt.section({ name, order: 0, text: context => context.agent?.id ?? 'NO-AGENT' })
  } })
  await local
  const extra = { name: 'fixture-extra', text: 'ADDED' }
  const step = { name: 'fixture-step', text: 'ORIGINAL', order: 1 }
  const replace = [name, step.name].map(name => ({ name, text: 'REPLACED' }))
  const edit = { id: 'edit', kind: 'assembly', target: { sections: { add: [extra], replace } } }
  runtime.replace([{ moduleId: 'example', rules: compileRules([{ id: 'rule', then: [edit] }]) }])
  ctx.on('system-prompt/assemble', async (_initial, _context, next) => {
    const result = await next()
    return { ...result, sections: [...result.sections, step] }
  }, { global: true })
  const assemble = () => agent.ctx.systemPrompt.assemble({ agent, scope: agent, session: agent.session })
  const { sections } = await assemble()
  assert.equal(sections.find(item => item.name === name)?.text, 'REPLACED')
  assert.equal(sections.find(item => item.name === step.name)?.text, 'REPLACED')
  assert.equal((await read({ sessionId, name: step.name })).section.text, step.text)
  const list = await read({})
  assert.ok(list.names.includes(name))
  assert.equal(list.section, undefined)
  const added = await read({ sessionId, name: extra.name })
  assert.ok(added.names.includes(extra.name))
  assert.equal(added.section.text, extra.text)
  assert.equal((await read({ sessionId, name })).section.text, agent.id)
  assert.equal((await read({ name })).section.text, 'GLOBAL')
  const absent = await read({ sessionId: 'missing', name })
  assert.equal(absent.sessionActive, false)
  assert.notEqual(absent.section?.text, agent.id)
  assert.ok(!absent.names.includes(extra.name))
  await local.dispose()
  assert.equal((await read({ sessionId, name })).section.text, 'GLOBAL')
  runtime.replace([])
  await assemble()
  assert.ok(!(await read({ sessionId })).names.includes(extra.name))
})

for (const mode of ['早装', '后装', 'Native']) test(`官方会话提交的身份、PTC 声明及工具目录使用同一步已接受的投影（${mode}）`, async t => {
  const opaque = mode === '后装'
  const forcePtc = mode === 'Native'
  const require = createRequire(import.meta.url)
  const peer = createRequire(require.resolve('@deepseek-ai/dsh-agent-loop'))
  const { default: Sessions } = await import(pathToFileURL(peer.resolve('@deepseek-ai/dsh-session-store')).href)
  const id = opaque ? 'opaque-step-projection' : forcePtc ? 'native-step-projection' : 'step-projection'
  mkdirSync(join(moduleRoot, id), { recursive: true })
  writeFileSync(join(moduleRoot, id, 'module.yml'), JSON.stringify({ id, modules: forcePtc ? ['present-as', 'rule-engine'] : ['rule-engine'], rules: [
    { id: 'strip', then: [{ id: 'identity', kind: 'persona', stripDefaultIdentity: 'harness' }] },
    { id: 'tools', then: [
      { id: 'narrow', kind: 'tool-visibility', allow: ['fixture_keep', 'fixture_alias', 'fixture_absent', ...(opaque ? ['fixture_private'] : [])] },
      { id: 'catalog', kind: 'inject-text', config: { layer: 'runtime-context', strategy: 'placeholder',
        fill: 'tool-catalog', params: { action: 'narrow' }, text: 'CATALOG {{RESIDENT_TOOLS}}' } },
    ] },
  ] }))
  restoreModuleRules(join(moduleRoot, id))
  const root = new Context()
  let runtime, handle
  t.after(async () => { await runtime?.dispose(); await handle?.dispose(); await root.fiber.dispose() })
  for (const plugin of [Llm, Sessions, MemorySessionDataService, SessionProjections, SystemPrompt, Tools, Agents]) await root.use(plugin)
  const bodyRuns = { fixture_keep: 0, fixture_hidden: 0, fixture_private: 0, replacement: 0 }
  const namespaces = []
  root.provide('ptcRuntime', {
    language: 'typescript', programFormat: 'function-body', release: async () => {},
    resolve: request => ({ ...request, timeoutMs: 60_000 }),
    async run({ program, bindings }) {
      const functions = bindings.find(binding => binding.global === 'tools').functions
      namespaces.push(Object.keys(functions))
      const target = functions[program]
      if (target === undefined) return { output: [], error: { kind: 'exception', message: 'Binding missing' } }
      return { output: [{ type: 'text', text: await target({}) }] }
    },
  })
  if (opaque) {
    await root.use({ inject: ['tools', 'systemPrompt', 'ptcRuntime'], apply(ctx) {
      const registry = Object.freeze(new ptc.PtcToolRegistry(ctx, { name: 'run_code', config: { maxParallelSubCalls: 2 } }))
      registry.register({ name: 'fixture_private', description: 'Private fixture',
        parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute() { bodyRuns.fixture_private++; return 'private' },
      })
      registry.mountRoot()
    } })
  }
  root.effect(() => installRegistryRoots(root))
  if (!opaque) await root.use(forcePtc ? native : ptc)
  await root.use(Loop)
  root.provide('workingDirectory', { get: () => home, ensure: async () => home, set: async () => home })
  const requests = []
  class Model extends LlmAdapter {
    async resolveModel(provider, id) { return { provider, id, name: id } }
    async *stream(request) {
      requests.push(request)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['fixture'], new Model())
  const addTool = (name, count = name) => root.tools.register({ name, description: name,
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute() { bodyRuns[count]++; return name },
  })
  const withdrawKeep = addTool('fixture_keep')
  addTool('fixture_hidden')
  await root.use({ inject: ['tools'], apply(ctx) {
    mountCustomTools(ctx, { tools: [{ id: 'fixture_alias', name: 'fixture_alias', description: 'Alias fixture',
      parameters: { type: 'object' }, output: { schema: { type: 'object', additionalProperties: true } },
      execute: { kind: 'delegate', tool: opaque ? 'fixture_keep' : 'fixture_hidden' },
    }] })
  } })
  runtime = createAgentAssembly(root, { moduleRoot, enabledModules: () => [id] })
  handle = await root.agents.create({ sessionId: id, agentOptions: { provider: 'fixture', model: 'fixture' }, meta: { cwd: home } })
  const read = await bridgeReader(root, BRIDGE_ENDPOINTS.toolCatalog)
  const catalog = sessionId => read({ sessionId })
  assert.deepEqual(await catalog('absent'), { complete: false, tools: [] })
  const discovery = createDiscoveryRegistry()
  root.provide('promptToolDiscovery', discovery)
  const removeAdapter = discovery.register(handle.agent, 'tools', {
    kind: 'tools', tool: 'fixture_keep', unlock: { tool: 'fixture_keep', key: 'names' },
  })
  const scoped = new AgentToolRegistry()
  for (const name of ['mcp__fixture__label', 'unassigned']) scoped.register({
    name, description: 'token=synthetic', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: () => [] }, execute: () => assert.fail('read only'),
  })
  scoped.set(handle.agent, ['mcp__fixture__label'])
  const detach = root.tools.include(scoped)
  const directory = await catalog(id)
  removeAdapter()
  assert.equal(directory.unlockTool, opaque ? undefined : 'fixture_keep')
  assert.equal((await catalog(id)).unlockTool, undefined)
  detach()
  assert.equal(directory.complete, !opaque)
  assert.equal(directory.tools.some(tool => ['run_code', 'unassigned'].includes(tool.name)), false)
  if (!opaque) {
    assert.deepEqual(directory.tools.find(tool => tool.name === 'fixture_hidden'), { name: 'fixture_hidden', description: 'fixture_hidden' })
    assert.equal(directory.tools.some(tool => tool.name === 'mcp__fixture__label'), true)
    assert.doesNotMatch(JSON.stringify(directory), /synthetic/)
  }
  handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Present tools.' }], source: { kind: 'user' } }))
  await handle.agent.whenIdle()
  assert.equal(requests.length, 1)
  const text = messages => messages.flatMap(message => message.content.filter(block => block.type === 'text').map(block => block.text)).join('\n')
  const committed = handle.agent.session.snapshotEvents().filter(event => event.type === 'system/message').map(event => event.data.message)
  for (const system of [text(committed), text(requests[0].messages.filter(message => message.role === 'system'))]) {
    assert.match(system, /fixture_keep/)
    assert.doesNotMatch(system, /fixture_hidden|fixture_alias|You are an AI agent powered by DeepSeek Harness\./)
  }
  if (!opaque) assert.match(text(requests[0].messages), /CATALOG fixture_keep\n/)
  assert.deepEqual(requests[0].tools.map(tool => tool.name), ['run_code'])
  const agent = handle.agent
  const signal = AbortSignal.timeout(5000)
  const toolStep = ToolStep.capture(agent.ctx.tools, agent)
  await agent.ctx.systemPrompt.assemble({ agent, scope: agent, toolStep, signal })
  assert.equal(executableToolDefinition(agent.ctx.tools, 'fixture_alias', agent, toolStep), undefined)
  const run = async name => (await agent.ctx.tools.execute({
    agent, toolStep, signal,
    calls: [{ type: 'tool-call', id: name, name: 'run_code', arguments: JSON.stringify({ code: name, description: 'Read fixture label' }) }],
  })).results[0].result
  assert.equal((await run('fixture_keep')).isError, false)
  assert.equal((await run('fixture_hidden')).isError, true)
  assert.equal((await run('fixture_alias')).isError, true)
  if (opaque) assert.equal((await run('fixture_private')).isError, false)
  const visible = opaque ? ['fixture_keep', 'fixture_private'] : ['fixture_keep']
  assert.deepEqual(namespaces.map(names => names.sort()), Array.from({ length: opaque ? 4 : 3 }, () => visible))
  withdrawKeep()
  addTool('fixture_keep', 'replacement')
  assert.equal((await run('fixture_keep')).isError, true)
  assert.deepEqual(bodyRuns, { fixture_keep: 1, fixture_hidden: 0, fixture_private: opaque ? 1 : 0, replacement: 0 })
})

test('pre-step 工具条件遵守封存后的工具面，只读裁剪保留真实用户问句', async t => {
  const rules = [
    { id: 'surface', then: [{ id: 'allow', kind: 'tool-visibility', allow: ['keep', 'hidden'] }] },
    { id: 'notice', if: { all: [{ tool: { name: 'keep' } }, { tool: { name: 'hidden' } }] },
      then: [{ id: 'inject', kind: 'inject-text', config: { layer: 'pre-step', position: 'before-all', text: 'WRITE NOTICE' } }] },
    { id: 'missing', if: { not: { any: [{ tool: { name: 'keep' } }, { tool: { name: 'hidden' } }] } },
      then: [{ id: 'inject', kind: 'inject-text', config: { layer: 'pre-step', position: 'before-all', text: 'READ ONLY' } }] },
  ]
  const h = await harness(t, rules)
  const question = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '只读说明当前状态。' }] }
  const inject = async () => {
    const toolStep = ToolStep.capture(h.services.tools, h.agent)
    await h.services.prompt.assemble({ ...h.context, toolStep })
    return h.root.waterfall(scopeTarget(h.agent, h.agent), 'agent/pre-step', { ...h.context, toolStep },
      async () => ({ kind: 'continue', messages: [question] }))
  }
  const writable = await inject()
  assert.deepEqual(writable.messages.map(message => message.content[0].text), ['WRITE NOTICE', question.content[0].text], h.warnings.join('\n'))
  rules[0].then[0].allow = []
  h.write()
  h.runtime.schedule('step-surface')
  const narrowed = await inject()
  assert.equal(narrowed.kind, 'continue')
  assert.equal(narrowed.messages[0].content[0].text, 'READ ONLY')
  assert.deepEqual(narrowed.messages.slice(1), [question])
  const unknown = await h.root.waterfall(scopeTarget(h.agent, h.agent), 'agent/pre-step', { agent: h.agent },
    async () => ({ kind: 'continue', messages: [question] }))
  assert.deepEqual(unknown, { kind: 'continue', messages: [question] })
})

test('并发装配复用同一步，失败、取消与 owner 卸载关闭旧步骤', async t => {
  const h = await harness(t)
  const step = ToolStep.capture(h.rawTools, h.agent)
  let assemblies = 0
  const started = Promise.withResolvers(), resume = Promise.withResolvers()
  const off = h.root.on('system-prompt/assemble', async (_assembly, _context, next) => {
    assemblies++
    started.resolve()
    await resume.promise
    return next()
  })
  const context = { ...h.context, toolStep: step }
  const first = h.services.prompt.assemble(context)
  await started.promise
  const concurrent = h.services.prompt.assemble(context)
  await assert.rejects(h.execute(step), { code: 'TOOL_STEP_UNAVAILABLE' })
  assert.equal((await h.execute(step, 'keep', h.rawTools)).results[0].result.isError, true)
  resume.resolve()
  assert.equal(await first, await concurrent)
  assert.equal(assemblies, 1)
  assert.equal(await h.services.prompt.assemble(context), await first)
  off()
  const outsider = { id: 'outsider', session: { header: {} } }
  outsider.ctx = createScope(h.root, outsider).ctx
  await assert.rejects(h.services.tools.execute({
    agent: outsider, toolStep: step, signal: h.context.signal,
    calls: [{ type: 'tool-call', id: 'outsider', name: 'keep', arguments: '{}' }],
  }), { code: 'TOOL_STEP_UNAVAILABLE' })
  const failed = ToolStep.capture(h.rawTools, h.agent)
  const fail = h.root.on('system-prompt/assemble', () => { throw new Error('assembly failed') })
  await assert.rejects(h.services.prompt.assemble({ ...h.context, toolStep: failed }), /assembly failed/)
  await assert.rejects(h.execute(failed), { code: 'TOOL_STEP_UNAVAILABLE' })
  fail()
  const cancelled = ToolStep.capture(h.rawTools, h.agent)
  const abort = new AbortController()
  const cancel = h.root.on('system-prompt/assemble', async (_assembly, _context, next) => {
    const result = await next()
    abort.abort()
    return result
  })
  await assert.rejects(h.services.prompt.assemble({ ...h.context, toolStep: cancelled, signal: abort.signal }), { name: 'AbortError' })
  cancel()
  assert.equal((await h.execute(cancelled, 'keep', h.rawTools)).results[0].result.isError, true)
  await h.runtime.dispose()
  assert.equal((await h.execute(step, 'keep', h.rawTools)).results[0].result.isError, true)
  assert.equal(h.count(), 0)
})

async function realPtcAssemblyHarness(t, { modules, nodeConfig = {}, hostRoot, rootConfig }) {
  const modulesDirectory = mkdtempSync(join(home, 'real-ptc-modules-'))
  const workspaceRoot = mkdtempSync(join(home, 'real-ptc-workspace-'))
  const root = new Context()
  root.provide('fs', { processPathFromHostPath: path => path })
  await root.use(MemorySessionDataService)
  await root.use(SessionProjections)
  await root.use(SystemPrompt)
  await root.use(Tools)
  await root.use(LocalSubprocessRuntime)
  await root.use(LocalSandboxProvider)
  await root.use(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot })
  await root.use(NodePtcRuntime, nodeConfig)
  const officialInstance = root.get('ptcRuntime')[symbols.original] ?? root.get('ptcRuntime')
  const originalGet = root.reflect.get
  installPreStepCoordinator(root)
  root.provide('llm', {})
  root.provide('promptToolDiscovery', createDiscoveryRegistry())
  root.provide('workingDirectory', { get: () => workspaceRoot, ensure: async () => workspaceRoot, set: async () => workspaceRoot })
  if (hostRoot) await root.use(hostRoot, rootConfig)

  const spawnedHandles = []
  const rawSubprocess = root.subprocess[symbols.original] ?? root.subprocess
  const originalSpawn = rawSubprocess.spawn
  Object.defineProperty(rawSubprocess, 'spawn', {
    configurable: true,
    writable: true,
    value(spec) {
      const handle = Reflect.apply(originalSpawn, this, [spec])
      const entry = { handle, settled: false }
      handle.done.then(() => { entry.settled = true }, () => { entry.settled = true })
      spawnedHandles.push(entry)
      return handle
    },
  })

  const agents = []
  root.provide('agents', { list: () => agents })
  const enabledIds = []
  const writeModule = (id, spec) => {
    const dir = join(modulesDirectory, id)
    mkdirSync(dir, { recursive: true })
    const raw = JSON.stringify({ id, name: id, ...spec })
    if (!enabledIds.includes(id)) {
      writeFileSync(join(dir, 'module.yml'), raw)
      restoreModuleRules(dir)
      enabledIds.push(id)
    } else {
      commitModuleDefinition(loadModuleDefinition(dir), raw)
    }
  }
  for (const [id, spec] of Object.entries(modules)) writeModule(id, spec)

  const warnings = []
  const runtime = createAgentAssembly(root, {
    moduleRoot: modulesDirectory,
    enabledModules: () => [...enabledIds],
    warn: error => warnings.push(String(error)),
  })
  t.after(async () => {
    await runtime.dispose()
    await ptcDisableNodeApiState.settled()
    await root.fiber.dispose()
  })

  const makeAgent = async (id, parent) => {
    const session = await createUnpublishedSession(root, { id: id + '-session', meta: { cwd: workspaceRoot } })
    const agent = {
      id: id + '-agent',
      options: { model: 'next' },
      model: { current: () => ({ model: 'next' }) },
      session,
    }
    agent.ctx = createScope(root, agent, { parent }).ctx
    agents.push(agent)
    let services
    await agent.ctx.use({
      inject: ['tools', 'systemPrompt'],
      apply(ctx) {
        services = {
          get tools() { return ctx.tools },
          get prompt() { return ctx.systemPrompt },
        }
      },
    })
    await root.serial(scopeTarget(agent, agent), 'agent/created', { agent, source: 'startup' })
    await runtime.refresh()
    await ptcDisableNodeApiState.settled()
    return { agent, services }
  }
  const { agent, services } = await makeAgent('real-ptc')

  const runCode = async (code, { signal = AbortSignal.timeout(10000), toolStep = ToolStep.capture(services.tools, agent) } = {}) => {
    await services.prompt.assemble({ agent, scope: agent, toolStep, signal })
    const result = await services.tools.execute({
      agent,
      toolStep,
      signal,
      calls: [{ type: 'tool-call', id: 'ptc-call', name: 'run_code', arguments: JSON.stringify({ code, description: 'Run real PTC fixture' }) }],
    })
    return result.results[0].result
  }

  return {
    root,
    officialInstance,
    originalGet,
    runtime,
    agent,
    services,
    warnings,
    spawnedHandles,
    makeAgent,
    writeModule,
    disableModule(id) {
      const index = enabledIds.indexOf(id)
      if (index !== -1) enabledIds.splice(index, 1)
    },
    runCode,
  }
}

test('Native 根限制入口时保留宿主允许的工具，不放宽名单或拦截直调', async t => {
  const { root, agent, services } = await realPtcAssemblyHarness(t, {
    hostRoot: native, rootConfig: { allow: ['resident'] },
    modules: { presentation: { modules: ['present-as'] } },
  })
  for (const name of ['resident', 'hidden']) root.tools.register({
    name, description: name, parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: () => [] }, execute: () => name,
  })
  const signal = AbortSignal.timeout(5000)
  const toolStep = ToolStep.capture(services.tools, agent)
  const assembly = await services.prompt.assemble({ agent, scope: agent, toolStep, signal })
  assert.deepEqual(assembly.tools.map(tool => tool.name), ['resident'])
  const response = await services.tools.execute({ agent, toolStep, signal,
    calls: [{ type: 'tool-call', id: 'direct', name: 'resident', arguments: '{}' }],
  })
  assert.equal(response.results[0].result.isError, false)
})

for (const [label, hostRoot] of [['模块挂载根'], ['宿主 PTC', ptc], ['Native', native]]) test(`PTC 动态声明按工具独立投递，申请与回收遵守真实步骤权限（${label}）`, async t => {
  const { root, agent, services, makeAgent, runtime, disableModule } = await realPtcAssemblyHarness(t, {
    hostRoot,
    modules: { discovery: {
      modules: [...(hostRoot === ptc ? [] : ['present-as']), 'rule-engine', 'unlock-tools'],
      rules: [{ id: 'gate', then: [{ id: 'allow', kind: 'tool-visibility', allow: ['unlock_tools', 'resident'], deny: ['blocked'], discovery: { kind: 'tools', releaseIdle: true } }] }],
    } },
  })
  const calls = []
  const output = { title: 'Result', oneOf: [{ type: 'string' }, { type: 'null' }] }
  const register = (name, description = name) => root.tools.register({
    name, description, parameters: { type: 'object', properties: {} },
    output: { schema: output, render: (_args, value) => [{ type: 'text', text: value }] },
    execute() { calls.push(name); return name },
  })
  for (const name of ['resident', 'blocked', 'extra_two', 'extra_three']) register(name)
  const removeFirst = register('extra_one')
  const { session } = agent
  const signal = AbortSignal.timeout(9000)
  let step = 0, turn = 1, call = 0, toolStep, assembly
  const commit = retry => assembly.systemUpdates(retry).flatMap(({ message, intent }) => {
    const accepted = session.append('system/message', { turn, step, message }, intent).data.message
    return accepted.source.sections.map(section => ({
      name: section.name, state: section.state, text: accepted.content[section.contentIndex]?.text ?? '',
    }))
  })
  const advance = async () => {
    session.append('step/start', { turn, step: ++step })
    toolStep = ToolStep.capture(services.tools, agent)
    assembly = await services.prompt.assemble({ agent, session, scope: agent, toolStep, signal })
    return commit(false)
  }
  const execute = async (code, caller = agent, tools = services.tools, captured = toolStep) => (await tools.execute({
    agent: caller, toolStep: captured, signal,
    calls: [{ type: 'tool-call', id: 'ptc-' + ++call, name: 'run_code', arguments: JSON.stringify({ code, description: 'Inspect dynamic bindings' }) }],
  })).results[0].result
  const request = async args => {
    const result = await execute('inspect(await tools.unlock_tools(' + JSON.stringify(args) + '))')
    assert.equal(result.isError, false, result.error?.message)
  }
  const declares = name => section => section.text.includes(name + ':')
  session.append('turn/start', { turn })
  const first = await advance()
  const direct = async step => (await services.tools.execute({ agent, toolStep: step, signal,
    calls: [{ type: 'tool-call', id: 'direct-' + ++call, name: 'resident', arguments: '{}' }],
  })).results[0].result
  if (hostRoot === native) {
    assert.ok(services.tools.get('resident', agent))
    assert.deepEqual(assembly.tools.map(tool => tool.name), ['run_code'])
    assert.equal((await direct(toolStep)).isError, true)
  }
  const base = first.find(declares('resident'))
  assert.ok(base && declares('unlock_tools')(base))
  assert.equal(first.some(declares('blocked')), false)
  assert.equal(first.some(declares('extra_one')), false)
  const user = session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'inspect' }] }), { surfaceOp: 'append' })
  await request({ query: 'extra_one' })
  assert.deepEqual(await advance(), [])
  await request({ toolNames: ['extra_one'] })
  assert.equal((await execute('await tools.extra_one({})')).isError, true, '当前步骤尚未放行')
  const added = await advance()
  assert.ok(added.some(declares('extra_one')))
  assert.equal(added.some(declares('resident')), false, '解锁时不再投递常驻工具声明')
  assert.equal(added.length, 1)
  const [one] = added
  assert.notEqual(one.name, base.name)
  assert.equal((await execute('await tools.extra_one({})')).isError, false)
  await request({ toolNames: ['extra_one', 'extra_two', 'extra_three', 'blocked', 'missing_fixture'] })
  const batch = await advance()
  const two = batch.find(declares('extra_two')), three = batch.find(declares('extra_three'))
  assert.ok(batch.length === 2 && two && three && two.name !== three.name)
  assert.ok(!batch.some(declares('blocked')) && !batch.some(declares('extra_one')))
  assert.equal(batch.some(declares('missing_fixture')), false)
  assert.equal((await execute('await tools.blocked({})')).isError, true)
  assert.equal((await execute('await tools.resident({})')).isError, false)
  await request({ toolNames: ['extra_two'] })
  assert.deepEqual(await advance(), [])
  removeFirst()
  assert.equal((await execute('await tools.extra_one({})')).isError, true)
  register('extra_one', 'Changed fixture')
  const changed = await advance()
  assert.deepEqual(changed.map(row => row.name), [one.name])
  assert.match(changed[0].text, /Changed fixture/)
  assert.deepEqual(commit(true), [])
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  session.append('turn/start', { turn: ++turn })
  step = 0
  const retired = await advance()
  assert.deepEqual(retired.map(row => row.name).sort(), batch.map(row => row.name).sort())
  assert.ok(retired.every(row => row.state === 'retired'))
  assert.equal((await execute('await tools.extra_two({})')).isError, true)
  await request({ toolNames: ['extra_two'] })
  const restored = await advance()
  assert.deepEqual(restored.map(row => row.name), [two.name])
  assert.equal((await execute('await tools.extra_two({})')).isError, false)
  session.append('compaction/summary', {
    compactionId: 'fixture', summary: [{ type: 'text', text: 'inspect' }], shadowedRange: { start: user.seq, end: user.seq },
    shadowedSeqs: [user.seq], shadowedTokenCount: 1, provider: 'fixture', model: 'next',
  })
  const rebuilt = commit(true)
  assert.ok(rebuilt.some(declares('resident')) && rebuilt.some(declares('extra_one')) && rebuilt.some(declares('extra_two')))
  assert.equal(rebuilt.some(declares('extra_three')), false)
  assert.deepEqual(commit(true), [])
  const { agent: other, services: otherServices } = await makeAgent('other-ptc', hostRoot ? agent : undefined)
  const otherStep = ToolStep.capture(otherServices.tools, other)
  const isolated = await otherServices.prompt.assemble({ agent: other, scope: other, session: other.session, toolStep: otherStep, signal })
  const blocks = isolated.systemUpdates(false).flatMap(({ message }) => message.content)
  assert.ok(blocks.some(declares('resident')))
  assert.equal(blocks.some(declares('extra_two')), false)
  assert.equal((await execute('await tools.extra_two({})', other, otherServices.tools, otherStep)).isError, true)
  assert.deepEqual(calls, ['extra_one', 'resident', 'extra_two'])
  if (hostRoot === native) {
    disableModule('discovery')
    await runtime.refresh()
    assert.equal(services.tools.get('run_code', agent), undefined)
    assert.equal((await direct(toolStep)).isError, true)
    await advance()
    assert.equal((await direct(toolStep)).isError, false)
  }
})

test('工具面收窄允许已准入的专用 PTC 入口调用私有绑定，显式拒绝仍优先', async t => {
  const { root, agent, services } = await realPtcAssemblyHarness(t, {
    modules: {
      'private-program': {
        modules: ['rule-engine'],
        rules: [{ id: 'surface', then: [
          { id: 'allow', kind: 'tool-visibility', allow: ['cua_run_code'] },
          { id: 'deny', kind: 'tool-visibility', deny: ['blocked'] },
        ] }],
      },
    },
  })
  await root.use(native)
  const calls = []
  await agent.ctx.use({ inject: ['tools', 'ptcRuntime', 'workingDirectory'], apply(ctx) {
    const registry = new ptc.PtcToolRegistry(ctx, { name: 'cua_run_code', runtime: ctx.ptcRuntime })
    for (const name of ['cua', 'blocked', 'shared']) {
      const tool = {
        name, description: name, parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute() { calls.push(name); return name },
      }
      registry.register(tool)
      if (name === 'shared') ctx.tools.register(tool)
    }
    ctx.tools.include(registry)
  } })
  const signal = AbortSignal.timeout(5000)
  const toolStep = ToolStep.capture(services.tools, agent)
  const assembly = await services.prompt.assemble({ agent, scope: agent, toolStep, signal })
  assert.deepEqual(assembly.tools.map(tool => tool.name), ['cua_run_code'])
  const execute = async (name, code) => (await services.tools.execute({
    agent, toolStep, signal,
    calls: [{ type: 'tool-call', id: name, name, arguments: JSON.stringify({ code, description: 'Check private bindings' }) }],
  })).results[0].result
  assert.equal((await execute('cua')).isError, true)
  const result = await execute('cua_run_code', 'inspect(await tools.cua({}))')
  assert.equal(result.isError, false, result.error?.message)
  assert.match((await execute('cua_run_code', 'await tools.blocked({})')).error.message, /outside the sealed step/)
  assert.match((await execute('cua_run_code', 'await tools.shared({})')).error.message, /outside the sealed step/)
  assert.deepEqual(calls, ['cua'])
})

test('Ultra 在请求和执行检查中识别同一步的 PTC 子代理，保持模型直调限制', async t => {
  const h = await realPtcAssemblyHarness(t, {
    modules: { delegation: {
      modules: ['present-as', 'rule-engine'],
      rules: [{ id: 'surface', then: [{ id: 'allow', kind: 'tool-visibility', allow: ['subagent'] }] }],
    } },
  })
  const { root, agent, services } = h
  const definition = {
    name: 'subagent', host: 'independent', description: 'Return a delegation label',
    guidance: { section: 'tool:subagent', order: 'TOOL_SUBAGENT', text: 'Delegate' },
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: () => 'delegated',
  }
  const withdraw = root.tools.register(definition)
  const signal = AbortSignal.timeout(5000)
  const target = scopeTarget(agent, agent)
  const modelSelection = { provider: 'openai-codex', model: 'fixture', reasoningEffort: 'ultra' }
  const toolStep = ToolStep.capture(services.tools, agent)
  const payload = { agent, turn: 1, step: 1, signal }
  const assembly = await services.prompt.assemble({ agent, scope: agent, modelSelection, toolStep, signal })
  assert.deepEqual(assembly.tools.map(tool => tool.name), ['run_code'])
  await root.waterfall(target, 'agent/pre-step', { ...payload, modelSelection, messages: [] }, async () => ({ kind: 'enter', messages: [] }))
  const requestLookup = input => root.waterfall(target, 'agent/request', input, async () => agent.ctx.get('tools').get('subagent', agent))
  assert.equal(await requestLookup({ ...payload, step: 2 }), undefined)
  assert.equal(await requestLookup(payload), definition)
  const tools = agent.ctx.get('tools')
  assert.equal(tools.get('subagent', agent), undefined)
  assert.equal((await tools.execute({ agent, toolStep, signal,
    calls: [{ type: 'tool-call', id: 'direct', name: 'subagent', arguments: '{}' }],
  })).results[0].result.isError, true)
  tools.guard(exec => {
    if (exec.name === 'subagent' && tools.get(exec.name, agent) !== definition) return 'delegation definition changed'
  })
  const result = await h.runCode('inspect(await tools.subagent({}))', { toolStep, signal })
  assert.equal(result.isError, false, result.error?.message)
  assert.match(JSON.stringify(result.value), /delegated/)
  withdraw()
  root.tools.register({ ...definition })
  assert.equal(await requestLookup(payload), undefined)
})

test('present-as 挂载 host: bound，且取消 run_code 时向窄化后的嵌套绑定函数透传第 2 参数 AbortSignal', async t => {
  const h = await realPtcAssemblyHarness(t, {
    modules: {
      'ptc-host-bound': {
        modules: ['present-as', 'rule-engine'],
        rules: [
          { id: 'deny-hidden', then: [{ id: 'deny', kind: 'tool-visibility', deny: ['fixture_denied'] }] },
        ],
      },
    },
  })

  const entry = h.services.tools.get('run_code', h.agent)
  assert.equal(entry?.host, 'bound')
  const assembled = await h.services.prompt.assemble({ agent: h.agent, scope: h.agent, signal: AbortSignal.timeout(5000) })
  assert.deepEqual(assembled.tools.map(tool => tool.name), ['run_code'])

  let capturedSecondArgSignal
  let nestedExecSignal
  let resolvedBindingKeys = []
  const started = Promise.withResolvers()
  const originalResolve = h.officialInstance.resolve
  Object.defineProperty(h.officialInstance, 'resolve', {
    configurable: true,
    value(request) {
      const bindings = request.bindings?.map(binding => {
        if (binding.global !== 'tools') return binding
        resolvedBindingKeys = Object.keys(binding.functions)
        const target = binding.functions.slow_probe
        if (typeof target !== 'function') return binding
        return {
          ...binding,
          functions: Object.assign(Object.create(null), binding.functions, {
            slow_probe: (rawArgs, signal) => {
              capturedSecondArgSignal = signal
              return target(rawArgs, signal)
            },
          }),
        }
      })
      return Reflect.apply(originalResolve, this, [{ ...request, bindings }])
    },
  })

  h.root.tools.register({
    name: 'slow_probe',
    description: 'Wait until aborted',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute(_args, exec) {
      nestedExecSignal = exec.signal
      started.resolve()
      return new Promise((_, reject) => {
        if (exec.signal.aborted) {
          reject(exec.signal.reason ?? new Error('aborted'))
          return
        }
        exec.signal.addEventListener('abort', () => reject(exec.signal.reason ?? new Error('aborted')), { once: true })
      })
    },
  })
  h.root.tools.register({
    name: 'fixture_denied',
    description: 'Denied fixture tool',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: () => 'denied',
  })

  const controller = new AbortController()
  const pending = h.runCode('await tools.slow_probe({});', { signal: controller.signal })
  await started.promise
  assert.deepEqual(resolvedBindingKeys, ['slow_probe'])
  assert.ok(capturedSecondArgSignal instanceof AbortSignal)
  assert.equal(capturedSecondArgSignal.aborted, false)
  controller.abort(new Error('cancel ptc run'))
  const result = await pending
  assert.equal(result.isError, true)
  assert.equal(capturedSecondArgSignal.aborted, true)
  assert.equal(nestedExecSignal?.aborted, true)
})

test('ptc-disable-node-api 进程级控制切换、tool-visibility 协同与释放真实子进程', async t => {
  const h = await realPtcAssemblyHarness(t, {
    modules: {
      'ptc-node-ctl': {
        modules: ['present-as', 'rule-engine'],
        rules: [
          { id: 'deny-tool', then: [{ id: 'deny', kind: 'tool-visibility', deny: ['fixture_denied'] }] },
          { id: 'disable-node', executionScope: 'process', then: [{ id: 'ctl', kind: 'host-control', capability: 'ptc-disable-node-api', value: true }] },
        ],
      },
    },
    nodeConfig: { timeoutMs: 15_000, maxTimeoutMs: 30_000 },
  })

  let deniedCalls = 0
  h.root.tools.register({
    name: 'fixture_allowed',
    description: 'Allowed tool',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: () => 'ok',
  })
  h.root.tools.register({
    name: 'fixture_denied',
    description: 'Denied tool',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: () => { deniedCalls++; return 'denied' },
  })

  const activeWhenTrue = h.agent.ctx.get('ptcRuntime')[symbols.original] ?? h.agent.ctx.get('ptcRuntime')
  assert.notEqual(activeWhenTrue, h.officialInstance)
  assert.deepEqual(activeWhenTrue.timeout, { defaultMs: 15_000, maxMs: 30_000 })
  assert.match(h.services.tools.get('run_code', h.agent).description, /Node APIs .* unavailable/i)
  assert.equal(ptcDisableNodeApiState.status().available, true)
  assert.ok(h.runtime.ruleDiagnostics().records.some(record => record.channel === 'host:ptc-disable-node-api' && record.identityOutcome === 'matched'))

  const processProbe = await h.runCode('inspect(process.version);')
  assert.equal(processProbe.isError, true)
  assert.match(processProbe.content.map(block => block.text).join('\n'), /process is not defined/)

  const allowedProbe = await h.runCode('const r = await tools.fixture_allowed({}); inspect(r);')
  assert.equal(allowedProbe.isError, false)
  assert.match(allowedProbe.content.map(block => block.text).join('\n'), /ok/)

  const deniedProbe = await h.runCode('await tools.fixture_denied({});')
  assert.equal(deniedProbe.isError, true)
  assert.equal(deniedCalls, 0)

  const handlesDuringTrue = [...h.spawnedHandles]
  assert.ok(handlesDuringTrue.length >= 1)

  h.writeModule('ptc-node-ctl', {
    modules: ['present-as', 'rule-engine'],
    rules: [
      { id: 'deny-tool', then: [{ id: 'deny', kind: 'tool-visibility', deny: ['fixture_denied'] }] },
      { id: 'disable-node', executionScope: 'process', then: [{ id: 'ctl', kind: 'host-control', capability: 'ptc-disable-node-api', value: false }] },
    ],
  })
  await h.runtime.refresh()
  await ptcDisableNodeApiState.settled()

  const activeWhenFalse = h.agent.ctx.get('ptcRuntime')[symbols.original] ?? h.agent.ctx.get('ptcRuntime')
  assert.equal(activeWhenFalse, h.officialInstance)
  assert.doesNotMatch(h.services.tools.get('run_code', h.agent).description, /Node APIs .* unavailable/i)
  for (const entry of handlesDuringTrue) assert.equal(entry.settled, true)

  const restoredProbe = await h.runCode('inspect(typeof process);')
  assert.equal(restoredProbe.isError, false)
  assert.match(restoredProbe.content.map(block => block.text).join('\n'), /object/)

  const deniedAfterRestore = await h.runCode('await tools.fixture_denied({});')
  assert.equal(deniedAfterRestore.isError, true)
  assert.equal(deniedCalls, 0)

  h.writeModule('ptc-node-ctl', {
    modules: ['present-as', 'rule-engine'],
    rules: [
      { id: 'deny-tool', then: [{ id: 'deny', kind: 'tool-visibility', deny: ['fixture_denied'] }] },
      { id: 'disable-node', executionScope: 'process', then: [{ id: 'ctl', kind: 'host-control', capability: 'ptc-disable-node-api', value: true }] },
    ],
  })
  await h.runtime.refresh()
  const handlesSecondTrueStart = h.spawnedHandles.length
  const processProbeAgain = await h.runCode('inspect(process.version);')
  assert.equal(processProbeAgain.isError, true)
  assert.match(processProbeAgain.content.map(block => block.text).join('\n'), /process is not defined/)
  const handlesSecondTrue = h.spawnedHandles.slice(handlesSecondTrueStart)
  assert.ok(handlesSecondTrue.length >= 1)

  h.writeModule('ptc-node-ctl', {
    modules: ['present-as', 'rule-engine'],
    rules: [
      { id: 'deny-tool', then: [{ id: 'deny', kind: 'tool-visibility', deny: ['fixture_denied'] }] },
    ],
  })
  await h.runtime.refresh()
  await ptcDisableNodeApiState.settled()
  assert.equal(h.agent.ctx.get('ptcRuntime')[symbols.original] ?? h.agent.ctx.get('ptcRuntime'), h.officialInstance)
  for (const entry of handlesSecondTrue) assert.equal(entry.settled, true)
  assert.equal(h.root.reflect.get, h.originalGet)

  // 多模块冲突（true 与 false 并存）报不可用并保留原 NodePtcRuntime
  h.writeModule('ptc-node-ctl', {
    modules: ['present-as', 'rule-engine'],
    rules: [{ id: 'disable-node', executionScope: 'process', then: [{ id: 'ctl', kind: 'host-control', capability: 'ptc-disable-node-api', value: true }] }],
  })
  h.writeModule('ptc-node-conflict', {
    modules: ['rule-engine'],
    rules: [{ id: 'enable-node', executionScope: 'process', then: [{ id: 'ctl', kind: 'host-control', capability: 'ptc-disable-node-api', value: false }] }],
  })
  await h.runtime.refresh()
  await ptcDisableNodeApiState.settled()
  assert.equal(ptcDisableNodeApiState.status().available, false)
  assert.match(ptcDisableNodeApiState.status().reason, /conflict/i)
  assert.equal(h.agent.ctx.get('ptcRuntime')[symbols.original] ?? h.agent.ctx.get('ptcRuntime'), h.officialInstance)
  assert.ok(h.runtime.ruleDiagnostics().records.some(record => record.channel === 'host:ptc-disable-node-api' && record.identityOutcome === 'condition-unavailable'))

  h.disableModule('ptc-node-conflict')
  await h.runtime.refresh()
  assert.equal(ptcDisableNodeApiState.status().available, true)
  assert.notEqual(h.agent.ctx.get('ptcRuntime')[symbols.original] ?? h.agent.ctx.get('ptcRuntime'), h.officialInstance)

  const control = { id: 'disable-node', executionScope: 'process', then: [{ id: 'ctl', kind: 'host-control', capability: 'ptc-disable-node-api', value: true }] }
  const ptc = { use: 'plugin.presentation', with: { mode: 'ptc' } }
  for (const mode of ['disable', 'ensure']) {
    h.writeModule('ptc-node-ctl', { capabilities: [ptc, { use: 'plugin.rules' }], rules: [control] })
    await h.runtime.refresh()
    assert.notEqual(h.agent.ctx.get('ptcRuntime')[symbols.original] ?? h.agent.ctx.get('ptcRuntime'), h.officialInstance)
    h.writeModule('ptc-node-ctl', {
      capabilities: [ptc, { use: 'plugin.rules', mode }],
      rules: mode === 'disable' ? [control] : [{ ...control, enabled: false }, { ...control, id: 'pending' }],
    })
    const conflictId = 'conflict-' + mode
    h.writeModule(conflictId, { capabilities: [{ use: 'plugin.presentation', with: { mode: 'native' } }] })
    await assert.rejects(h.runtime.refresh(), /plugin.presentation/)
    await ptcDisableNodeApiState.settled()
    assert.ok((h.agent.ctx.get('ptcRuntime')[symbols.original] ?? h.agent.ctx.get('ptcRuntime')) === h.officialInstance,
      '发布冲突时须撤回已停用的进程规则，且不能提前应用新规则')
    assert.equal(h.root.reflect.get, h.originalGet)
    h.disableModule(conflictId)
  }
})
