import SessionProjections from '@deepseek-ai/dsh-session-projection'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parse } from 'yaml'
import { Context } from '@deepseek-ai/cordis'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { bindScopeParent, createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import { AgentToolRegistry, ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { createDiscoveryRegistry } from '../../src/engine/discovery.ts'
import { lastContextActivationDiagnostics } from '../../src/engine/context-activation.ts'
import { createPreStepSource } from '../../src/engine/pre-step-source.ts'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as nativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import * as ptcRegistry from '@deepseek-ai/dsh-tool-registry-ptc'
import NodePtcRuntime from '@deepseek-ai/dsh-ptc-runtime-node'
import LocalSandboxProvider from '@deepseek-ai/dsh-sandbox-local'
import { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { isolatedHome, fixtureRule } from '../fixtures/host-harness.mjs'

const { moduleRoot } = isolatedHome('pt-assembly-')
const { prepareAssembly, createAgentAssembly } = await import('../../src/runtime/agent-assembly.ts')
const { installPreStepCoordinator } = await import('../../src/runtime/pre-step-coordinator.ts')
const { mountRuleSources } = await import('../../src/engine/rule-runtime.ts')
const { commitModuleDefinition, loadModuleDefinition, restoreModuleRules, readModuleDefinitionExport } = await import('../../src/host/module-slices.ts')
const { loadModuleMetadataSpec } = await import('../../src/host/module-spec.ts')
const { RULES_SETTINGS_FILE } = await import('../../src/host/paths.ts')
const { editModuleRuleContent, readModuleRules } = await import('../../src/host/module-rules.ts')

const hasEveryService = () => true
const peer = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-agent-loop'))
const official = name => import(pathToFileURL(peer.resolve('@deepseek-ai/dsh-' + name)).href)

async function installPtcRuntime(root) {
  for (const plugin of [(await official('fs-local')).default, LocalSubprocessRuntime, LocalSandboxProvider]) await root.use(plugin)
  await root.use(SandboxPolicyService, { workspaceRoot: moduleRoot })
  await root.use(NodePtcRuntime)
}

async function liveAssembly(t, enabledModules, beforeAssembly) {
  const root = new Context()
  await root.use(MemorySessionDataService)
  await root.use(SessionProjections)
  await root.use(SystemPrompt)
  await root.use(ToolRuntime)
  await root.use(nativeRegistry)
  root.provide('llm', {})
  const agents = []
  root.provide('agents', { list: () => agents })
  await beforeAssembly?.(root)
  const coordinator = installPreStepCoordinator(root)
  const warnings = []
  const runtime = createAgentAssembly(root, { moduleRoot, enabledModules, warn: (message) => warnings.push(message) })
  t.after(async () => { await runtime.dispose(); await root.fiber.dispose() })
  const makeAgent = async (id, depth = 0, parent) => {
    const session = await createUnpublishedSession(root, { id, meta: { delegationDepth: depth } })
    const agent = { id, options: {}, session }
    agent.ctx = createScope(root, agent, { parent }).ctx
    agents.push(agent)
    await root.serial(scopeTarget(agent, agent), 'agent/created', { agent, source: 'startup' })
    return agent
  }
  const inject = (agent, wait = async () => {}, messages = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER' }] }]) =>
    root.waterfall(scopeTarget(agent, agent), 'agent/pre-step', { agent, signal: new AbortController().signal, messages }, async () => {
      await wait()
      return { kind: 'enter', messages, startsRequestSeries: true }
    })
  const assemble = async (agent, toolStep) => {
    let prompt
    const request = agent.ctx.use({ inject: ['systemPrompt'], async apply(ctx) { prompt = await ctx.systemPrompt.assemble({ agent, scope: agent, toolStep }) } })
    try { await request; return prompt } finally { await request.dispose() }
  }
  return { root, runtime, makeAgent, inject, assemble, warnings, coordinator }
}

test('请求等待发布时卸载装配，释放本实例的来源监听并保留其他订阅', async t => {
  const { startRuleAgent } = await import('../fixtures/live-rule-agent.mjs')
  const { enableTablePath } = await import('../../src/host/config-store.ts')
  const { ctx, agent } = await startRuleAgent(t)
  const file = enableTablePath(moduleRoot)
  const external = () => {}
  const watcher = fs.watchFile(file, { persistent: false, interval: 200 }, external)
  t.after(() => fs.unwatchFile(file, external))
  const before = watcher.listeners('change')
  const runtime = createAgentAssembly(ctx, { moduleRoot, enabledModules: () => [] })
  await runtime.settled()
  assert.ok(watcher.listenerCount('change') > before.length)
  runtime.schedule()
  const request = agent.ctx.systemPrompt.assemble({ agent, scope: agent, modelSelection: agent.model.current() })
  await Promise.all([assert.rejects(request, { code: 'TOOL_STEP_UNAVAILABLE' }), runtime.dispose()])
  assert.deepEqual(watcher.listeners('change'), before)
})

test('工具面只按声明提供技能搜索，技能面和其他旧格式保留回退，最后一个来源撤销时释放', async t => {
  const notice = 'notice-source', allow = 'allow-source'
  const rules = [fixtureRule({ id: 'notice', text: '请用 skill_search 搜索工作技能。' })]
  const useRules = { use: 'plugin.rules' }
  const useSkills = { use: 'plugin.skill-search' }
  installFixture(notice, { id: notice, modules: ['rule-engine', 'unlock-tools'] })
  installFixture(allow, { id: allow, capabilities: [useRules], rules: [
    { id: 'whitelist', then: [{ id: 'visible', kind: 'tool-visibility', allow: ['skill_load'] }] },
  ] })
  const enabled = [notice]
  const { root, runtime, makeAgent } = await liveAssembly(t, () => enabled)
  const main = await makeAgent('skills-main'), child = await makeAgent('skills-child', 1)
  const names = agent => root.tools.getAll(agent).map(tool => tool.name).filter(name => name.startsWith('skill_')).sort()
  const pair = ['skill_load', 'skill_search']
  const state = () => runtime.capabilityStatus(notice).find(row => row.agentId === main.id && row.use === useSkills.use)?.state
  assert.equal(state(), 'waiting')
  assert.ok(root.tools.get('unlock_tools', main))
  const service = root.use(SkillRegistry)
  await service
  root.skills.register({ name: 'search-probe', source: 'runtime', description: 'sample', content: 'sample' })
  await runtime.settled()
  assert.deepEqual(names(main), pair)
  const result = await root.tools.get('skill_search', main).execute({ query: 'probe' }, { agent: main })
  assert.match(result.text, /search-probe/)
  await service.dispose()
  await runtime.settled()
  assert.equal(state(), 'waiting')
  assert.deepEqual(names(main), [])
  const restored = root.use(SkillRegistry)
  await restored
  await runtime.settled()
  assert.equal(state(), 'mounted')
  enabled.push(allow)
  await runtime.refresh()
  assert.deepEqual(names(main), pair)
  enabled.shift()
  await runtime.refresh()
  assert.deepEqual(names(child), [])
  enabled[0] = notice
  installFixture(notice, { id: notice, rules, capabilities: [useRules, { ...useSkills, audience: 'subagent' }] })
  await runtime.refresh()
  assert.deepEqual(names(main), [])
  assert.deepEqual(names(child), pair)
  installFixture(notice, { id: notice, rules, capabilities: [useRules, { ...useSkills, mode: 'disable' }] })
  await runtime.refresh()
  assert.deepEqual(names(child), [])
  installFixture(notice, { id: notice, capabilities: [useRules], rules: [
    { id: 'from-file', if: { scope: { audience: 'main' } }, then: [{ id: 'n', kind: 'inject-text', config: { templateFile: './notice.yml' } }] },
  ] }, { 'notice.yml': 'text: use skill_load' })
  await runtime.refresh()
  assert.deepEqual(names(main), [])
  assert.deepEqual(names(child), [])
  const { createModuleCapability, readModuleCapabilities, replaceModuleCapabilities } = await import('../../src/host/module-capabilities.ts')
  enabled[0] = 'tool-surface'
  const toolsDir = installFixture('tool-surface', { modules: ['rule-engine', 'unlock-tools'] })
  await runtime.refresh()
  assert.deepEqual(names(main), [])
  assert.deepEqual(names(child), [])
  const explicit = replaceModuleCapabilities(toolsDir, [useSkills], readModuleCapabilities(toolsDir).revision)
  await runtime.refresh()
  assert.deepEqual(names(main), pair)
  assert.deepEqual(names(child), pair)
  replaceModuleCapabilities(toolsDir, [], explicit.revision)
  assert.deepEqual(readModuleCapabilities(toolsDir).capabilities, [])
  await runtime.refresh()
  assert.deepEqual(names(main), [])
  assert.deepEqual(names(child), [])
  const id = 'skill-surface'
  enabled[0] = id
  const dir = installFixture(id, { capabilities: [useRules] })
  await runtime.refresh()
  assert.deepEqual(names(main), pair)
  assert.deepEqual(names(child), pair)
  const edit = readModuleCapabilities(dir)
  assert.deepEqual(edit.capabilities, [useRules, useSkills])
  createModuleCapability(dir, { action: 'create', capabilityId: 'present-as' })
  assert.deepEqual(loadModuleDefinition(dir).source.capabilities, [useRules, { use: 'plugin.presentation' }])
  const created = readModuleCapabilities(dir)
  const saved = replaceModuleCapabilities(dir, created.capabilities, created.revision)
  await restored.dispose()
  await installPtcRuntime(root)
  await main.ctx.use(ptcRegistry)
  await child.ctx.use(ptcRegistry)
  await runtime.refresh()
  assert.equal(runtime.moduleGenerations(id).find(row => row.agentId === main.id)?.generation, saved.revision, JSON.stringify(runtime.capabilityStatus(id)))
  replaceModuleCapabilities(dir, [useRules], saved.revision)
  assert.deepEqual(loadModuleDefinition(dir).source.capabilities, [useRules, { ...useSkills, mode: 'disable' }])
  await runtime.refresh()
  assert.deepEqual(names(main), [])
  assert.deepEqual(names(child), [])
  const legacy = 'legacy-skill-fallback'
  enabled[0] = legacy
  const legacyDir = installFixture(legacy, { id: legacy, modules: [] })
  createModuleCapability(legacyDir, { action: 'create', capabilityId: 'present-as' })
  await runtime.refresh()
  assert.equal(runtime.moduleGenerations(legacy).find(row => row.agentId === main.id)?.generation, readModuleCapabilities(legacyDir).revision)
  const legacySkills = () => runtime.capabilityStatus(legacy).find(row => row.agentId === main.id && row.use === useSkills.use)
  assert.equal(legacySkills().state, 'waiting')
  await root.use(SkillRegistry)
  await runtime.settled()
  assert.equal(legacySkills().state, 'mounted')
  enabled[0] = notice
  installFixture(notice, { id: notice, capabilities: [useRules], rules: [fixtureRule({ id: 'unrelated', text: 'plain' })] })
  await runtime.refresh()
  assert.deepEqual(names(main), [])
})

test('生成恢复按旧配置与声明受众的交集生效，状态与实际流一致', async t => {
  const id = 'recovery-audience'
  const moduleConfigs = { 'generation-recovery': { audience: 'main', silentReasoningChars: 3 } }
  installFixture(id, { id, modules: ['generation-recovery'], moduleConfigs })
  const { root, runtime, makeAgent } = await liveAssembly(t, () => [id])
  const main = await makeAgent('recovery-main'), child = await makeAgent('recovery-child', 1)
  const output = async agent => {
    const stream = root.waterfall(scopeTarget(agent, agent), 'llm/stream', { sessionId: agent.id },
      () => [{ type: 'reasoning-delta', index: 0, text: 'abcdef' }])
    return (await Array.fromAsync(stream))[0].text
  }
  const states = () => runtime.capabilityStatus(id).filter(row => row.use === 'plugin.generation-recovery').map(row => [row.agentId, row.state])
  assert.deepEqual(await Promise.all([output(main), output(child)]), ['abc', 'abcdef'])
  assert.deepEqual(states(), [[main.id, 'mounted'], [child.id, 'disabled']])
  const capabilities = [{ use: 'plugin.generation-recovery', audience: 'subagent' }]
  installFixture(id, { id, capabilities, moduleConfigs })
  await runtime.refresh(id)
  assert.deepEqual(await Promise.all([output(main), output(child)]), ['abcdef', 'abcdef'])
  assert.deepEqual(states(), [[child.id, 'disabled']])
  installFixture(id, { id, capabilities: [{ ...capabilities[0], with: { silentReasoningChars: 3 } }] })
  await runtime.refresh(id)
  assert.deepEqual(await Promise.all([output(main), output(child)]), ['abcdef', 'abc'])
  assert.deepEqual(states(), [[child.id, 'mounted']])
})

test('关闭一个来源的呈现配置不影响其他来源，继承的工具根撤回后等待宿主重选', async t => {
  const enabled = ['presentation-off', 'presentation-on']
  for (const id of enabled) installFixture(id, {
    id, layerSettings: { 'tool-pipeline': { presentAsEnabled: id === 'presentation-on' } },
    capabilities: [{ use: 'plugin.presentation', with: { mode: 'native', subagentMode: 'ptc' } }],
  })
  const { root, runtime, makeAgent } = await liveAssembly(t, () => enabled)
  const key = {}
  const preset = createScope(root, key)
  const native = preset.ctx.use(nativeRegistry)
  await native
  const main = await makeAgent('shared-presentation', 0, key)
  assert.deepEqual(enabled.map(id => runtime.capabilityStatus(id)[0]?.state), ['disabled', 'inherited'])
  const states = () => runtime.capabilityStatus('presentation-on').map(row => row.state)
  await native.dispose()
  assert.throws(() => root.tools.getAll(main), { code: 'TOOL_REGISTRY_UNAVAILABLE' })
  assert.deepEqual(states(), ['waiting'])
  await installPtcRuntime(root)
  const ptc = preset.ctx.use(ptcRegistry)
  await ptc
  const child = await makeAgent('shared-presentation-child', 1, key)
  assert.ok(root.tools.get('run_code', child))
  assert.equal(root.tools.get('run_code', main), root.tools.get('run_code', child))
  assert.deepEqual(states(), ['conflict', 'inherited'])
  await ptc.dispose()
  assert.throws(() => root.tools.getAll(child), { code: 'TOOL_REGISTRY_UNAVAILABLE' })
  assert.deepEqual(states(), ['waiting', 'waiting'])
  await preset.ctx.use(nativeRegistry)
  assert.deepEqual(states(), ['inherited', 'conflict'])
})

test('多个模块只装配停用来源中引用的规则和工具，来源更新后同步，最后一处撤回后释放', async t => {
  const moduleId = 'library'
  const publish = text => installFixture(moduleId, {
    id: moduleId, variables: { label: 'source' },
    capabilities: [{ use: 'plugin.rules' }, { use: 'plugin.unlock-tools' }, { use: 'plugin.custom-tools' }],
    customTools: [' selected ', 'unselected'].map(id => ({
      id, description: id, parameters: {}, output: { schema: { type: 'object', additionalProperties: true } },
      execute: { kind: 'fs', action: 'read', path: 'note.md' },
    })),
    rules: [fixtureRule({ id: 'note', enabled: false, text, position: 'after-user' }),
      fixtureRule({ id: 'private', text: 'PRIVATE', position: 'after-user' })],
  })
  publish('{{label}}')
  const enabled = ['consumer-a', 'consumer-b']
  for (const id of enabled) installFixture(id, { id, resourceRefs: [
    { kind: 'rule', moduleId, ruleId: 'note' },
    { kind: 'capability', moduleId, use: 'plugin.unlock-tools' },
    { kind: 'tool', moduleId, toolId: 'selected' },
  ] })
  const { root, runtime, makeAgent, inject } = await liveAssembly(t, () => enabled)
  const agent = await makeAgent('consumer')
  const check = async (...texts) => {
    const { messages } = await inject(agent)
    assert.deepEqual(messages.flatMap(message => message.content.map(block => block.text)), ['USER', ...texts])
    for (const name of ['unlock_tools', 'selected']) assert.equal(!!root.tools.get(name, agent), texts.length > 0, name)
    assert.equal(root.tools.get('unselected', agent), undefined)
  }
  await check('source')
  enabled.pop()
  await runtime.refresh()
  await check('source')
  publish('updated')
  await runtime.refresh(moduleId)
  await check('updated')
  enabled.pop()
  await runtime.refresh()
  await check()
})

test('工具根撤回时普通自定义工具与插件工具暂停生效，重选后恢复', async t => {
  const id = 'tool-root-availability'
  installFixture(id, { id, capabilities: [{ use: 'plugin.unlock-tools' }, { use: 'plugin.custom-tools' }], customTools: [{
    id: 'simple', description: 'simple', parameters: {}, output: { schema: { type: 'object', additionalProperties: true } },
    execute: { kind: 'fs', action: 'read', path: 'note.md' },
  }] })
  const { root, runtime, makeAgent } = await liveAssembly(t, () => [id])
  const agent = await makeAgent('tool-root')
  const check = state => {
    assert.equal(runtime.moduleGenerations(id)[0].generation !== undefined, state === 'mounted')
    assert.deepEqual(runtime.capabilityStatus(id).map(row => row.state), [state, state])
  }
  const native = agent.ctx.use(nativeRegistry)
  await native
  const tool = root.tools.get('simple', agent)
  assert.ok(tool)
  check('mounted')
  await native.dispose()
  assert.throws(() => root.tools.getAll(agent), { code: 'TOOL_REGISTRY_UNAVAILABLE' })
  check('waiting')
  await installPtcRuntime(root)
  const ptc = agent.ctx.use(ptcRegistry)
  await ptc
  check('mounted')
  await ptc.dispose()
  check('waiting')
  await agent.ctx.use(nativeRegistry)
  assert.equal(root.tools.get('simple', agent), tool)
  check('mounted')
})

test('发现只提示当前 Agent 可见的同组工具和命中技能的依据', async t => {
  const id = 'discovery-scope'
  installFixture(id, { id, capabilities: [{ use: 'plugin.unlock-tools' }, { use: 'plugin.skill-search' }] })
  const { root, makeAgent } = await liveAssembly(t, () => [id], ctx => ctx.use(SkillRegistry))
  const agent = await makeAgent('reader')
  const tools = new AgentToolRegistry()
  for (const name of ['sample_read', 'sample_edit', 'samplex_read']) {
    tools.register({ name, description: name, parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object' }, render: () => [] }, execute: () => ({}) })
  }
  root.tools.include(tools)
  tools.set(agent, ['sample_read', 'samplex_read'])
  const search = async (name, query) => (await root.tools.get(name, agent).execute({ query }, { agent })).text
  const suggestion = await search('unlock_tools', 'sample_list')
  assert.match(suggestion, /sample_read/)
  assert.doesNotMatch(suggestion, /sample_edit|samplex_read/)
  tools.set(agent, ['sample_edit'])
  assert.doesNotMatch(await search('unlock_tools', 'sample_list'), /sample_read/)
  root.skills.register({ name: 'topic-probe', source: 'runtime', description: 'Overview\nSecond detail',
    whenToUse: 'Special occasion', content: 'Body only' })
  assert.match(await search('skill_search', 'detail'), /Second detail/)
  const usage = await search('skill_search', 'special')
  assert.match(usage, /Special occasion/)
  assert.doesNotMatch(usage, /Body only/)
})

test('工具发现按去除首尾空白的名称在下一步恢复，排除 MCP 和禁用工具', async t => {
  const id = 'discovery-restore'
  installFixture(id, { id, modules: ['rule-engine', 'unlock-tools'], rules: [
    { id: 'gate', then: [{ id: 'allow', kind: 'tool-visibility', allow: ['unlock_tools', 'ops_discover_tools'], deny: ['ops_blocked'], discovery: { kind: 'tools' } }] },
  ] })
  const { root, makeAgent, assemble } = await liveAssembly(t, () => [id], ctx => ctx.provide('promptToolDiscovery', createDiscoveryRegistry()))
  const agent = await makeAgent('discover')
  for (const name of ['sample', 'ops_sample', 'ops_discover_tools', 'ops_blocked', 'mcp__fixture__read']) root.tools.register({
    name, description: name, parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object' }, render: () => [] }, execute: () => ({}),
  })
  const names = async step => (await assemble(agent, step)).tools.map(tool => tool.name).sort()
  const step = ToolStep.capture(root.tools, agent)
  const resident = ['ops_discover_tools', 'unlock_tools']
  assert.deepEqual(await names(step), resident)
  const unlock = async args => (await root.tools.get('unlock_tools', agent).execute(args, { agent, toolStep: step })).text
  const match = await unlock({ query: 'ops_sample' })
  assert.match(match, /ops_sample/)
  assert.doesNotMatch(match, /ops_discover_tools/)
  assert.doesNotMatch(await unlock({ query: 'ops_blocked' }), /ops_discover_tools|ops_blocked/)
  assert.match(await unlock({ query: 'ops_absent' }), /ops_discover_tools/)
  assert.match(await unlock({ toolNames: ['ops_absent'] }), /ops_discover_tools/)
  const args = { toolNames: [' sample ', ' ops_sample ', ' ops_blocked ', ' mcp__fixture__read '] }
  const feedback = await unlock({ toolNames: [...args.toolNames, 'unlock_tools', 'absent_probe'] })
  assert.doesNotMatch(feedback, /ops_discover_tools/)
  const groups = feedback.split('\n').map(line =>
    line.match(/\b(?:sample|ops_sample|ops_blocked|unlock_tools|absent_probe|mcp__fixture__read)\b/g)?.sort()).filter(Boolean)
  assert.deepEqual(groups.sort(), [['absent_probe'], ['mcp__fixture__read'], ['ops_blocked'], ['ops_sample', 'sample'], ['unlock_tools']])
  agent.session.append('tool/ptc-dispatch', { name: 'unlock_tools', arguments: args })
  assert.deepEqual(await names(step), resident)
  assert.deepEqual(await names(ToolStep.capture(root.tools, agent)), [...resident, 'sample', 'ops_sample'].sort())
})

test('闲置回收仅在正常完成的用户回合移除未调用的申请，保留常驻工具', async t => {
  const id = 'idle-discovery'
  installFixture(id, { id, modules: ['rule-engine', 'unlock-tools'], rules: [
    { id: 'gate', then: [{ id: 'allow', kind: 'tool-visibility', allow: ['keep'], discovery: { kind: 'tools', releaseIdle: true } }] },
  ] })
  const { root, makeAgent, assemble } = await liveAssembly(t, () => [id], ctx => ctx.provide('promptToolDiscovery', createDiscoveryRegistry()))
  const agent = await makeAgent('idle')
  for (const name of ['keep', 'used', 'idle']) root.tools.register({
    name, description: name, parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object' }, render: () => [] }, execute: () => ({}),
  })
  const names = async () => (await assemble(agent, ToolStep.capture(root.tools, agent))).tools.map(tool => tool.name).sort()
  const append = (type, data) => agent.session.append(type, data)
  append('tool/call', { name: 'unlock_tools', arguments: JSON.stringify({ toolNames: ['idle', 'used'] }) })
  const initial = await names()
  assert.ok(initial.includes('idle') && initial.includes('used'))
  for (const [turn, kind, source] of [[1, 'aborted', 'user'], [2, 'completed', 'plugin'], [3, 'completed', 'user']]) {
    append('turn/start', { turn })
    agent.session.append('user/message', { role: 'user', source: { kind: source }, content: [] }, { surfaceOp: 'append' })
    assert.deepEqual(await names(), initial)
    append('tool/ptc-dispatch', { name: 'used', arguments: {} })
    append('turn/end', { turn, reason: { kind } })
    if (turn < 3) assert.deepEqual(await names(), initial)
  }
  assert.deepEqual(await names(), initial.filter(name => name !== 'idle'))
})

test('官方能力随 Agent 的动态工具增删更新，保留其他 Agent 的可见性', async t => {
  const id = 'agent-visibility'
  installFixture(id, { id, capabilities: [{ use: 'official.web', tools: ['web_search'], mode: 'inherit' }] })
  const { root, runtime, makeAgent } = await liveAssembly(t, () => [id])
  const tools = new AgentToolRegistry()
  tools.register({ name: 'web_search', description: 'Search', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object' }, render: () => [] }, execute: () => ({}) })
  root.tools.include(tools)
  const a = await makeAgent('first'), b = await makeAgent('second')
  const states = () => runtime.capabilityStatus(id).map(row => [row.agentId, row.state])
  assert.deepEqual(states(), [['first', 'waiting'], ['second', 'waiting']])
  tools.set(a, ['web_search'])
  assert.deepEqual(states(), [['first', 'inherited'], ['second', 'waiting']])
  tools.set(a, [])
  tools.set(b, ['web_search'])
  assert.deepEqual(states(), [['first', 'waiting'], ['second', 'inherited']])
})

test('级联委派随目标出现、受限与撤回更新状态，无法核对 PTC 目录时不可用', async t => {
  const id = 'delegate-chain'
  const delegate = (name, tool) => ({ id: name, description: name, parameters: {},
    output: { schema: { type: 'object', additionalProperties: true } }, execute: { kind: 'delegate', tool } })
  installFixture(id, { id, modules: [], customTools: [delegate('alias', 'relay'), delegate('relay', 'todo_write')] })
  const key = {}
  const { root, runtime, makeAgent, assemble } = await liveAssembly(t, () => [id], async ctx => {
    await installPtcRuntime(ctx)
    await createScope(ctx, key).ctx.use(ptcRegistry)
  })
  const agent = await makeAgent('native-delegate')
  const check = async state => {
    const entry = runtime.moduleGenerations(id).find(item => item.agentId === agent.id)
    assert.equal(entry.generation !== undefined, state === 'mounted')
    const statuses = runtime.capabilityStatus(id).filter(item => item.agentId === agent.id && item.use === 'plugin.custom-tools')
    assert.deepEqual(statuses.map(row => row.state), [state, state])
    if (state === 'waiting') for (const status of statuses) assert.match(status.detail, /todo_write/)
    const toolStep = ToolStep.capture(root.tools, agent)
    const prompt = await assemble(agent, toolStep)
    for (const name of ['alias', 'relay']) assert.equal(prompt.tools.some(tool => tool.name === name), state === 'mounted')
  }
  await check('waiting')
  const target = root.use(await official('tool-todo'), { allowParallelInProgress: false })
  await target
  await check('mounted')
  const lift = agent.ctx.get('tools').restrict({ deny: ['todo_write'] })
  await check('waiting')
  lift()
  await check('mounted')
  const opaque = await makeAgent('opaque-delegate', 1, key)
  assert.ok(root.tools.get('run_code', opaque))
  const ptcStates = () => runtime.capabilityStatus(id).filter(row => row.agentId === opaque.id && row.use === 'plugin.custom-tools').map(row => row.state)
  assert.deepEqual(ptcStates(), ['unavailable', 'unavailable'])
  const published = opaque.ctx.use(ptcRegistry)
  await published
  assert.deepEqual(ptcStates(), ['mounted', 'mounted'])
  await target.dispose()
  await check('waiting')
  assert.deepEqual(ptcStates(), ['waiting', 'waiting'])
  await published.dispose()
  assert.deepEqual(ptcStates(), ['waiting', 'waiting'])
})

test('尚未激活的官方委派工具撤回后仍可补挂，提供者晚到时生效', async t => {
  const id = 'agent-late-provider'
  installFixture(id, { id, capabilities: [{ use: 'official.subagent' }] })
  const { root, runtime, makeAgent } = await liveAssembly(t, () => [id])
  for (const name of ['fs-local', 'working-directory', 'subagent']) await root.use((await official(name)).default)
  const preset = root.use(await official('tool-subagent'), { provider: 'spawn' })
  await preset
  const agent = await makeAgent('delegate')
  assert.equal(runtime.capabilityStatus(id)[0]?.state, 'waiting')
  await preset.dispose()
  await runtime.settled()
  await root.use(Spawn, { providerName: 'spawn' })
  await runtime.settled()
  assert.ok(root.tools.get('subagent', agent))
  assert.equal(runtime.capabilityStatus(id)[0]?.state, 'mounted')
})

test('官方能力按当前预设补挂，切回已提供工具的预设时释放补挂', async t => {
  const id = 'agent-preset-switch'
  installFixture(id, { id, capabilities: [{ use: 'official.todo' }] })
  const enabled = []
  const { root, runtime, makeAgent } = await liveAssembly(t, () => enabled)
  const first = {}, second = {}
  const preset = createScope(root, first)
  await preset.ctx.use(await official('tool-todo'), { allowParallelInProgress: false })
  const agent = await makeAgent('switch')
  const parent = bindScopeParent(agent, first)
  const current = () => root.tools.get('todo_write', agent)
  const inherited = current()
  assert.ok(inherited)
  enabled.push(id)
  await runtime.refresh()
  assert.equal(current(), inherited)
  parent.rebind(second)
  root.emit('tools/change')
  await runtime.settled()
  assert.ok(current())
  assert.notEqual(current(), inherited)
  parent.rebind(first)
  root.emit('tools/change')
  await runtime.settled()
  assert.equal(current(), inherited)
  parent.rebind(second)
  root.emit('tools/change')
  parent.rebind(first)
  root.emit('tools/change')
  await runtime.settled()
  assert.equal(current(), inherited)
})

test('真实注入：启用配置进入主/子会话正确位置，关闭项不注入，释放后不再贡献', async (t) => {
  const installed = writeModuleFixture('live-injection', {
    modules: ['prompt-config-engine'],
    version: '2.4.7',
    layerSettings: { 'agent-request': { modelProvider: 'fixture-provider' } },
    promptConfigs: [
      { id: 'main', text: 'MAIN', audience: 'main', position: 'before-all' },
      { id: 'child', text: 'CHILD', audience: 'subagent', position: 'after-user' },
      { id: 'off', text: 'OFF', enabled: false },
      { id: 'system', layer: 'system-section', text: 'SYSTEM' },
      { id: 'promoted', text: 'PROMOTED', promotion: 'main', audience: 'main', position: 'after-user' },
    ],
  })
  fs.rmSync(join(installed, 'module.yml'), { force: true })
  const metadata = loadModuleMetadataSpec(installed)
  assert.equal(metadata.name, 'live-injection')
  assert.equal(metadata.version, '2.4.7')
  assert.equal(metadata.params.modelProvider, 'fixture-provider')
  const exported = parse(readModuleDefinitionExport(installed).text)
  assert.equal(exported.version, '2.4.7')
  assert.equal(exported.layerSettings['agent-request'].modelProvider, 'fixture-provider')
  const h = await liveAssembly(t, () => ['live-injection'])
  await h.runtime.refresh()
  const existing = readModuleRules(installed).rules.find(rule => rule.id === 'main')
  const { enabled: _enabled, group: _group, groupScope: _groupScope, exclusive: _exclusive, ...body } = existing
  const named = join(installed, 'rules', 'main.yml')
  writeFileSync(named, JSON.stringify({ id: 'main', executionScope: 'process',
    then: [{ id: 'process-control', kind: 'host-control', capability: 'command-confine-passthrough', value: true }] }))
  await h.runtime.refresh()
  assert.ok(JSON.stringify(h.runtime.ruleDiagnostics()).includes('process-control'), '没有 Agent 时直接配装手改后的进程规则')
  writeFileSync(named, JSON.stringify(body))
  await h.runtime.refresh()
  h.root.systemPrompt.context({ name: 'test:context', order: 0, text: 'CONTEXT' })
  const main = await h.makeAgent('main-live')
  const child = await h.makeAgent('child-live', 1)
  await h.runtime.settled()
  const texts = (result) => result.messages.flatMap((message) => message.content.map((block) => block.text))
  assert.deepEqual(texts(await h.inject(main)), ['MAIN', 'USER'])
  assert.deepEqual(texts(await h.inject(child)), ['USER', 'CHILD'])
  const entered = Promise.withResolvers(), finish = Promise.withResolvers()
  const inFlight = h.inject(main, async () => { entered.resolve(); await finish.promise })
  await entered.promise
  const before = readModuleRules(installed)
  const next = structuredClone(before.rules.find(rule => rule.id === 'main'))
  next.then[0].config.text = 'NEXT REQUEST'
  const edited = editModuleRuleContent(installed, { previousId: next.id, rule: next }, before.revisions)
  assert.equal(edited.deferUntilRequest, true)
  assert.equal(h.runtime.adoptAtNextRequest('live-injection'), true)
  await h.runtime.settled()
  assert.equal(h.runtime.moduleGenerations('live-injection').find(item => item.agentId === main.id)?.generation, before.definitionRevision)
  assert.deepEqual(texts(await h.inject(main)), ['NEXT REQUEST', 'USER'])
  assert.equal(h.runtime.moduleGenerations('live-injection').find(item => item.agentId === main.id)?.generation, edited.definitionRevision)
  finish.resolve()
  assert.deepEqual(texts(await inFlight), ['MAIN', 'USER'])
  const system = await h.root.systemPrompt.assemble({ agent: main, scope: main })
  assert.ok(system.sections.some((section) => section.text === 'SYSTEM'))
  assert.ok(system.contexts.some((context) => context.text === 'CONTEXT'))
  const record = (type) => {
    if (type === 'assistant/message') {
      const turn = main.session.snapshotEvents().filter(event => event.type === 'turn/start').length + 1
      main.session.append('turn/start', { turn })
      main.session.append('step/start', { turn, step: 1 })
      const event = main.session.append(type, {
        turn, step: 1, stream: [],
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'assistant fixture' }],
          source: { kind: 'model', provider: 'fixture', model: 'fixture' },
        }),
      }, { surfaceOp: 'append' })
      main.session.append('step/end', { turn, step: 1 })
      main.session.append('turn/end', { turn, reason: { kind: 'completed' } })
      h.root.emit(scopeTarget(main.session, main), 'session/event', main.session, event)
      return
    }
    const event = main.session.append(type, { compactionId: `compaction-${main.session.seq}`, turn: 1 })
    h.root.emit(scopeTarget(main.session, main), 'session/event', main.session, event)
  }
  record('assistant/message')
  assert.deepEqual(texts(await h.inject(main)), ['NEXT REQUEST', 'USER', 'PROMOTED'])
  record('compaction/end')
  assert.deepEqual(texts(await h.inject(main)), ['NEXT REQUEST', 'USER'])
  record('assistant/message')
  assert.deepEqual(texts(await h.inject(main)), ['NEXT REQUEST', 'USER', 'PROMOTED'])
  const chainDir = join(moduleRoot, 'managed-chain')
  mkdirSync(chainDir)
  installFixture('managed-chain', { id: 'managed-chain', modules: ['rule-engine'], configOrder: { chain: 1000 }, rules: [{
    id: 'chain', layer: 'pre-step', if: { all: [{ scope: { audience: 'main' } }, { phase: { promoted: true } }] },
    then: [
      { id: 'template', kind: 'inject-text', config: { templateFile: './template.json', position: 'before-all' } },
      { id: 'a', kind: 'inject-text', config: { id: 'chain-a', layer: 'pre-step', sourceKind: 'plugin', text: 'CHAIN-A', position: 'after-user' } },
      { id: 'filter', kind: 'pre-step-filter', blockKinds: ['skill-catalog'], blockPlugins: ['chain-a'] },
      { id: 'b', kind: 'inject-text', config: { id: 'chain-b', layer: 'pre-step', sourceKind: 'plugin', text: 'CHAIN-B', position: 'after-user', dedupe: 'session' } },
    ],
  }] }, { 'template.json': JSON.stringify({ text: 'TEMPLATE', source: { kind: 'user' } }) })
  fs.rmSync(join(chainDir, 'rules'), { recursive: true })
  const checks = { main: 0, child: 0 }
  const releases = []
  for (const [key, agent] of [['main', main], ['child', child]]) {
    const prepared = await prepareAssembly(moduleRoot, 'managed-chain', hasEveryService)
    releases.push(mountRuleSources(agent.ctx, [{ moduleId: 'managed-chain', rules: prepared.rules }]))
    const evaluate = prepared.rules[0].when
    prepared.rules[0].when = Object.assign(subject => { checks[key]++; return evaluate(subject) }, evaluate)
  }
  const withUser = ['NEXT REQUEST', 'TEMPLATE', 'USER', 'PROMOTED', 'CHAIN-B']
  assert.deepEqual(texts(await h.inject(main)), withUser, '受管批次逐动作执行 A→过滤A→B，后置注入跟随用户消息')
  const outcomes = actor => lastContextActivationDiagnostics(actor.session).preStep?.records
    .filter(entry => entry.moduleId === 'managed-chain').map(({ actionId, result }) => [actionId, result])
  assert.deepEqual(outcomes(main), [['template', 'included'], ['a', 'removed'], ['b', 'included']])
  assert.deepEqual(texts(await h.inject(child)), ['USER', 'CHILD'])
  assert.deepEqual(outcomes(child), [])
  assert.deepEqual(checks, { main: 1, child: 1 }, '同一执行帧每规则只判断一次')
  record('compaction/end')
  assert.deepEqual(texts(await h.inject(main)), ['NEXT REQUEST', 'USER'])
  record('assistant/message')
  assert.deepEqual(texts(await h.inject(main)), withUser)
  assert.equal(checks.main, 3, '压缩后同一规则重判、重晋升，仍每批一次')
  const skipped = await h.inject(main, undefined, [])
  assert.deepEqual(texts(skipped), ['NEXT REQUEST', 'TEMPLATE'], '缺少用户消息时跳过后置注入')
  assert.deepEqual(outcomes(main), [['template', 'included'], ['a', 'no-user'], ['b', 'no-user']])
  for (const message of skipped.messages) {
    const event = main.session.append('user/message', message, { surfaceOp: 'append' })
    h.root.emit(scopeTarget(main.session, main), 'session/event', main.session, event)
  }
  const resumed = await h.inject(main)
  assert.deepEqual(texts(resumed), withUser, '下一次有用户消息时仍可投递并保留原有顺序')
  assert.equal(resumed.startsRequestSeries, true)
  const batch = ['user', 'skill-catalog', 'skill-invocation', 'host-added', 'plugin'].map(kind => ({
    role: 'user', source: kind === 'plugin' ? { kind, plugin: 'other' } : { kind }, content: [{ type: 'text', text: kind }],
  }))
  assert.deepEqual(texts(await h.inject(main, undefined, batch)), ['NEXT REQUEST', 'TEMPLATE', 'user', 'PROMOTED', 'CHAIN-B', 'skill-invocation', 'host-added', 'plugin'])
  const reject = h.coordinator.registerPreset('reject', createPreStepSource({
    sourceId: 'reject', ctx: main.ctx, configs: [],
    ruleActions: [{ id: 'reject', sequence: Number.MAX_SAFE_INTEGER, handler: async () => ({ kind: 'reject' }) }],
  }))
  assert.deepEqual(await h.inject(main), { kind: 'reject' })
  assert.ok(outcomes(main).some(([, result]) => result === 'rejected'))
  reject()
  for (const release of releases) release()
  assert.deepEqual(h.warnings, [])
  await h.runtime.dispose()
  assert.deepEqual(texts(await h.inject(main)), ['USER'])
  const after = await h.root.systemPrompt.assemble({ agent: main, scope: main })
  assert.equal(after.sections.some((section) => section.text === 'SYSTEM'), false)
  assert.ok(after.contexts.some((context) => context.text === 'CONTEXT'))
})

test('新建 Agent 和已有实例重挂都记录首次挂载失败，另一实例成功不清错', async t => {
  const id = 'initial-rejection', healthy = 'initial-healthy'
  const dir = writeModuleFixture(id, { modules: ['rule-engine'], promptConfigs: [{ id, layer: 'system-section', text: 'SECTION' }] })
  writeModuleFixture(healthy, { modules: ['rule-engine'], promptConfigs: [{ id: healthy, text: 'HEALTHY' }] })
  const enabledModules = () => [id, healthy]
  const h = await liveAssembly(t, enabledModules)
  await h.runtime.refresh()
  const section = h.root.systemPrompt.section
  let rejectNext = true
  t.mock.method(h.root.systemPrompt, 'section', function (config) {
    if (rejectNext && config.name.includes(id)) {
      rejectNext = false
      throw new Error('HOST-SECTION-REJECTED')
    }
    return section.call(this, config)
  })
  const first = await h.makeAgent('first-rejected')
  const initial = h.runtime.publicationFailures(id)
  assert.equal(initial[0]?.moduleId, id)
  const other = await h.makeAgent('later-accepted')
  assert.deepEqual(h.runtime.moduleIds(first.id), [healthy])
  assert.deepEqual(h.runtime.moduleIds(other.id), [id, healthy])
  assert.deepEqual(h.runtime.publicationFailures(id), initial)
  await h.runtime.dispose()

  rejectNext = true
  const mounted = createAgentAssembly(h.root, { moduleRoot, enabledModules, warn: () => {} })
  t.after(() => mounted.dispose())
  await mounted.settled()
  assert.equal(mounted.publicationFailures(id)[0]?.moduleId, id)
  assert.deepEqual(mounted.publicationFailures(healthy), [])
  const generation = readModuleRules(dir).definitionRevision
  await mounted.refreshModule(id, generation)
  assert.deepEqual(mounted.publicationFailures(), [])
  assert.deepEqual(mounted.moduleGenerations(id).map(row => row.generation), [generation, generation])
})

test('首次装配跳过坏模块，健康模块在主子会话继续注入，修复后恢复且释放干净', async (t) => {
  const write = (id, text, strategy = 'static') => writeModuleFixture(id, {
    modules: ['rule-engine'], promptConfigs: [{ id, text, strategy, position: 'after-user' }],
  })
  const invalid = write('isolated-broken', 'INVALID')
  const named = join(invalid, 'rules', 'isolated-broken.yml')
  const valid = readFileSync(named)
  writeFileSync(named, 'id: [')
  const healthy = writeModuleFixture('isolated-healthy', { modules: ['rule-engine'], promptConfigs: [
    { id: 'isolated-healthy', templateFile: 'body.json', position: 'after-user' },
  ] }, { 'body.json': JSON.stringify({ text: 'HEALTHY' }) })
  const template = join(healthy, 'body.json')
  const sourceFile = join(healthy, 'module.yml')
  const source = readFileSync(sourceFile)
  const healthyRules = join(healthy, 'rules')
  fs.rmSync(healthyRules, { recursive: true })
  assert.throws(() => loadModuleMetadataSpec(healthy), /缺少 rules/)
  assert.equal(fs.existsSync(healthyRules), false, '只读检查不物化缺失切片')
  const h = await liveAssembly(t, () => ['isolated-broken', 'isolated-healthy'])
  const agents = [await h.makeAgent('isolated-main'), await h.makeAgent('isolated-child', 1)]
  assert.deepEqual(h.runtime.moduleGenerations('isolated-broken').map(({ agentId }) => agentId), agents.map(agent => agent.id))
  assert.deepEqual(readdirSync(healthyRules).sort(), ['_settings.yml', 'isolated-healthy.yml', 'variables.yml'])
  assert.deepEqual(readFileSync(sourceFile), source, '启用模块从完整定义恢复规则切片')
  const texts = async agent => (await h.inject(agent)).messages.flatMap(message => message.content.map(block => block.text))
  for (const agent of agents) {
    assert.deepEqual(await texts(agent), ['USER', 'HEALTHY'])
    assert.deepEqual(h.runtime.moduleIds(agent.id), ['isolated-healthy'])
  }
  assert.deepEqual(readFileSync(sourceFile), source, '配装保留完整定义原字节')
  assert.ok(h.warnings.some(message => message.includes('isolated-broken')), '诊断标识故障模块')
  writeFileSync(template, JSON.stringify({ text: 'TEMPLATE-CHANGED' }))
  await h.assemble(agents[0])
  for (const agent of agents) assert.deepEqual(await texts(agent), ['USER', 'TEMPLATE-CHANGED'], '已启用来源按实际模板更新')
  fs.rmSync(healthyRules, { recursive: true })
  const recoveredRule = parse(valid.toString())
  recoveredRule.then[0].config.text = 'RECOVERED'
  writeFileSync(named, JSON.stringify(recoveredRule))
  await h.runtime.refresh()
  assert.deepEqual(fs.readdirSync(healthyRules).sort(), ['_settings.yml', 'isolated-healthy.yml', 'variables.yml'])
  await h.runtime.refresh('isolated-broken')
  await h.runtime.refresh('isolated-broken')
  for (const agent of agents) {
    assert.deepEqual(await texts(agent), ['USER', 'RECOVERED', 'TEMPLATE-CHANGED'])
    assert.deepEqual(h.runtime.moduleIds(agent.id), ['isolated-broken', 'isolated-healthy'])
  }
  writeFileSync(template, '{')
  await assert.rejects(h.runtime.refresh('isolated-healthy'), /templateFile/)
  await assert.rejects(h.runtime.refresh('isolated-broken'), /templateFile/)
  assert.deepEqual(h.runtime.publicationFailures().map(failure => failure.moduleId), ['isolated-healthy'], '只标记模板损坏的模块')
  await Promise.all([
    h.runtime.refreshModule('isolated-broken'),
    h.runtime.refreshModule('isolated-broken'),
    assert.rejects(h.runtime.refreshModule('isolated-healthy'), /templateFile/, '合批中的后续请求也收到自己模块的错误'),
  ])
  await h.runtime.refreshModule('isolated-broken')
  await h.runtime.refreshModule('isolated-broken', readModuleRules(invalid).definitionRevision)
  await assert.rejects(h.runtime.refreshModule('isolated-healthy', readModuleRules(healthy).definitionRevision), /templateFile/)
  assert.deepEqual(await texts(agents[0]), ['USER', 'RECOVERED', 'TEMPLATE-CHANGED'])
  writeFileSync(template, JSON.stringify({ text: 'TEMPLATE-FIXED' }))
  const deadline = performance.now() + 3000
  let current = await Promise.all(agents.map(texts))
  while (!current.every(messages => messages.includes('TEMPLATE-FIXED')) && performance.now() < deadline) {
    await delay(50)
    current = await Promise.all(agents.map(texts))
  }
  assert.deepEqual(current, agents.map(() => ['USER', 'RECOVERED', 'TEMPLATE-FIXED']))
  const recovered = readFileSync(named)
  writeFileSync(named, 'id: isolated-broken\nthen: [{id: invalid, kind: unknown-fixture-action}]\n')
  const newcomer = await h.makeAgent('isolated-newcomer')
  assert.deepEqual(await texts(newcomer), ['USER', 'TEMPLATE-FIXED'])
  assert.ok(h.warnings.some(message => message.includes('unknown-fixture-action')), '配装报告可解析规则的语义错误')
  const beforeSave = readModuleRules(healthy)
  const rule = structuredClone(beforeSave.rules[0])
  rule.then[0].config.text = 'HEALTHY-SAVED'
  delete rule.then[0].config.templateFile
  editModuleRuleContent(healthy, { previousId: rule.id, rule }, beforeSave.revisions)
  assert.equal(h.runtime.adoptAtNextRequest('isolated-healthy'), true)
  assert.deepEqual(await texts(newcomer), ['USER', 'HEALTHY-SAVED'], '定向保存健康模块不会挂回已跳过的坏模块')
  writeFileSync(named, recovered)
  await h.runtime.refresh('isolated-broken')
  const section = h.root.systemPrompt.section
  let rejectedMounts = 0
  t.mock.method(h.root.systemPrompt, 'section', function (config) {
    if (config.name.includes('isolated-broken') && rejectedMounts === 0) {
      rejectedMounts++
      throw new Error('HOST-SECTION-REJECTED')
    }
    return section.call(this, config)
  })
  const oldGeneration = h.runtime.moduleGenerations('isolated-broken')[0].generation
  write('isolated-healthy', 'HEALTHY-AFTER-RULE-FAILURE')
  await h.runtime.refresh('isolated-healthy')
  const brokenDir = writeModuleFixture('isolated-broken', { modules: ['rule-engine'], promptConfigs: [
    { id: 'isolated-broken-section', layer: 'system-section', text: 'REJECTED' },
  ] })
  const newGeneration = loadModuleDefinition(brokenDir).revision
  await assert.rejects(h.runtime.refresh('isolated-broken'), /HOST-SECTION-REJECTED/)
  const generations = h.runtime.moduleGenerations('isolated-broken')
  assert.deepEqual(new Set(generations.map(item => item.generation)), new Set([oldGeneration, newGeneration]))
  for (const agent of agents) {
    const used = generations.find(item => item.agentId === agent.id).generation
    assert.deepEqual(await texts(agent), ['USER', ...(used === oldGeneration ? ['RECOVERED'] : []), 'HEALTHY-AFTER-RULE-FAILURE'])
  }
  assert.equal(rejectedMounts, 1)
  h.runtime.schedule('isolated-broken')
  await h.assemble(agents[0])
  assert.equal(rejectedMounts, 1, '普通发布保留拒绝标记，避免同坏版本重新挂载')
  await assert.rejects(h.runtime.refresh('isolated-broken', oldGeneration), { code: 'rules-conflict' })
  assert.equal(rejectedMounts, 1, '过期代不触发运行发布')
  h.root.systemPrompt.section.mock.restore()
  const publishedRule = join(brokenDir, 'rules', 'isolated-broken-section.yml')
  const committedRule = readFileSync(publishedRule)
  const prior = readModuleRules(brokenDir)
  const changedDuringRetry = { ...prior.rules[0], name: 'SECOND SAVE' }
  let attemptedSave = false
  t.mock.method(h.root.systemPrompt, 'section', function (config) {
    if (!attemptedSave && config.name.includes('isolated-broken')) {
      attemptedSave = true
      assert.throws(() => editModuleRuleContent(brokenDir, { previousId: changedDuringRetry.id, rule: changedDuringRetry }, prior.revisions), { code: 'rules-conflict' })
    }
    return section.call(this, config)
  })
  await h.runtime.refresh('isolated-broken', newGeneration)
  assert.equal(attemptedSave, true)
  assert.deepEqual(readFileSync(publishedRule), committedRule, '重试只发布')
  assert.ok(h.runtime.moduleGenerations('isolated-broken').every(item => item.generation === newGeneration))
  await h.runtime.dispose()
  for (const agent of agents) {
    assert.deepEqual(await texts(agent), ['USER'])
    assert.deepEqual(h.runtime.moduleIds(agent.id), [])
  }
})

test('热更新：空启用表到多模块、配置启停与拒绝后重试都更新同一个 Agent，重复刷新不重复注入', async (t) => {
  const { setModuleEnabled, enabledModuleIds, writeGlobalLayerSettings } = await import('../../src/host/config-store.ts')
  for (const id of ['hot-a', 'hot-b']) writeModuleFixture(id, {
    modules: ['prompt-config-engine'],
    variables: { label: id },
    promptConfigs: [{ id, text: '{{label}}', position: 'after-user' }],
  })
  const h = await liveAssembly(t, () => enabledModuleIds(moduleRoot))
  const agent = await h.makeAgent('hot-agent')
  const injected = async () => (await h.inject(agent)).messages.flatMap(message => message.content.map(block => block.text))
  assert.deepEqual(await injected(), ['USER'])
  const child = await h.makeAgent('hot-child', 1)
  const childText = async () => (await h.inject(child)).messages.flatMap(message => message.content.map(block => block.text))
  const count = { id: 'hot-count', if: { count: { of: 'assistant-message', min: 1 } }, then: [
    { id: 'count-text', kind: 'inject-text', config: { layer: 'pre-step', text: 'COUNT', position: 'after-user' } },
  ] }
  installFixture('hot-a', { id: 'hot-a', modules: ['rule-engine'], rules: [count] })
  setModuleEnabled(moduleRoot, 'hot-a', true)
  await h.runtime.refresh()
  assert.deepEqual(await injected(), ['USER'])
  assert.deepEqual(await childText(), ['USER'])
  agent.session.append('turn/start', { turn: 1 })
  agent.session.append('step/start', { turn: 1, step: 1 })
  const assistantEvent = agent.session.append('assistant/message', {
    turn: 1, step: 1, stream: [],
    message: createAssistantMessage({
      content: [{ type: 'text', text: 'assistant fixture' }],
      source: { kind: 'model', provider: 'fixture', model: 'fixture' },
    }),
  }, { surfaceOp: 'append' })
  agent.session.append('step/end', { turn: 1, step: 1 })
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  h.root.emit(scopeTarget(agent.session, agent), 'session/event', agent.session, assistantEvent)
  assert.deepEqual(await injected(), ['USER', 'COUNT'])
  assert.deepEqual(await childText(), ['USER'], '共享定义的计数按 Agent 隔离')
  setModuleEnabled(moduleRoot, 'hot-b', true)
  await h.runtime.refresh()
  await h.runtime.refresh()
  assert.deepEqual(await injected(), ['USER', 'COUNT', 'hot-b'])
  writeModuleFixture('hot-a', {
    modules: ['prompt-config-engine'],
    promptConfigs: [{ id: 'hot-a', text: 'CHANGED', enabled: false, position: 'after-user' }],
  })
  await h.runtime.refresh('hot-a')
  assert.deepEqual(await injected(), ['USER', 'hot-b'])
  writeModuleFixture('hot-a', {
    modules: ['prompt-config-engine'],
    layerSettings: { 'agent-request': { modelTemperature: 0.1 } },
    promptConfigs: [{ id: 'hot-a', text: 'CHANGED', position: 'after-user' }],
  })
  await h.runtime.refresh('hot-a')
  assert.deepEqual(await injected(), ['USER', 'CHANGED', 'hot-b'])
  const changed = writeModuleFixture('hot-b', {
    modules: ['rule-engine'], promptConfigs: [{ id: 'hot-b', text: 'NEW-B', position: 'after-user' }],
  })
  const acceptedGeneration = loadModuleDefinition(changed).revision
  await h.runtime.refresh('hot-b')
  assert.equal(h.runtime.moduleGenerations('hot-b')[0].generation, acceptedGeneration)
  assert.deepEqual(await injected(), ['USER', 'CHANGED', 'NEW-B'])
  const requestTemperature = async () => (await h.root.waterfall(scopeTarget(agent, agent), 'agent/request',
    { agent, signal: new AbortController().signal }, async () => ({}))).temperature
  writeGlobalLayerSettings(moduleRoot, { modelTemperature: 0.3 })
  await h.runtime.refresh()
  assert.equal(await requestTemperature(), 0.3)
  writeGlobalLayerSettings(moduleRoot, { modelTemperature: 0.7 })
  await h.runtime.refresh('hot-a')
  assert.equal(await requestTemperature(), 0.7, '定向发布 A 时，B 也要采用变化后的全局参数')
  const named = join(changed, 'rules', 'hot-b.yml')
  const original = readFileSync(named)
  writeFileSync(named, 'id: [')
  assert.deepEqual(await injected(), ['USER', 'CHANGED', 'NEW-B'], '普通请求继续使用已接受的规则')
  writeFileSync(named, original)
  const settings = join(changed, 'rules', RULES_SETTINGS_FILE)
  const settingsText = readFileSync(settings)
  const handEdited = parse(settingsText.toString('utf8'))
  handEdited.rules['hot-b'].enabled = false
  writeFileSync(settings, JSON.stringify(handEdited))
  await h.assemble(agent)
  assert.deepEqual(await injected(), ['USER', 'CHANGED', 'NEW-B'], '手改共享设置时，普通请求仍使用已装配快照')
  await h.runtime.refresh('hot-b')
  assert.deepEqual(await injected(), ['USER', 'CHANGED'])
  writeFileSync(settings, settingsText)
  await h.runtime.refresh('hot-b')
  writeFileSync(settings, '{}')
  writeModuleFixture('hot-a', {
    modules: ['rule-engine'], promptConfigs: [{ id: 'hot-a', text: 'HEALTHY-UPDATE', position: 'after-user' }],
  })
  await assert.rejects(h.runtime.refresh(), /运行时配装更新失败/)
  assert.ok((await injected()).includes('HEALTHY-UPDATE'), '共享设置损坏不会阻止其他模块更新')
  assert.ok(h.runtime.publicationFailures().some(failure => failure.moduleId === undefined), '全量失败有诊断')
  assert.deepEqual(h.runtime.publicationFailures('hot-a'), [], '成功模块不继承全量发布的失败摘要')
  assert.deepEqual(h.runtime.publicationFailures('hot-b').map(failure => failure.moduleId), ['hot-b'])
  writeFileSync(settings, settingsText)
  writeModuleFixture('hot-b', {
    modules: ['rule-engine'], promptConfigs: [{ id: 'hot-b', text: 'RECOVERED-B', position: 'after-user' }],
  })
  await h.runtime.refresh('hot-b')
  assert.deepEqual(await injected(), ['USER', 'HEALTHY-UPDATE', 'RECOVERED-B'])
  assert.deepEqual(h.runtime.publicationFailures(), [], '定向重试验证全部存活 Agent 后清除旧全量诊断')
  setModuleEnabled(moduleRoot, 'hot-b', false)
  await h.runtime.refresh()
  assert.deepEqual(await injected(), ['USER', 'HEALTHY-UPDATE'])
  setModuleEnabled(moduleRoot, 'hot-a', false)
  await h.runtime.refresh()
  assert.deepEqual(await injected(), ['USER'])
  assert.deepEqual(h.runtime.moduleIds(agent.id), [])
})

test('运行装配拒绝重复或非法的模块声明，不静默删改成员', async () => {
  const id = 'invalid-declarations'
  for (const modules of [['rule-engine', 'rule-engine'], ['rule-engine', null], [' rule-engine ']]) {
    installFixture(id, { id, modules })
    await assert.rejects(prepareAssembly(moduleRoot, id, hasEveryService))
  }
})

test('模块启用在预检后遇到另一提交时拒绝互斥集合，保留原配置', async () => {
  const { setModuleEnabled, enabledModuleIds, enableTablePath } = await import('../../src/host/config-store.ts')
  for (const id of ['race-a', 'race-b']) {
    installFixture(id, {
      id, modules: ['rule-engine'], rules: [{
        ...fixtureRule({ id, text: id }), group: 'race', groupScope: 'cross-module', exclusive: true,
      }],
    })
  }
  const config = enableTablePath(moduleRoot)
  writeFileSync(config, '# keep comment\nschemaVersion: 3\nenabled: []\ncustom: stay\n')
  const original = fs.readFileSync
  let reads = 0
  let interleaved = false
  fs.readFileSync = function (file, ...args) {
    if (String(file) === config && ++reads === 2) {
      fs.readFileSync = original
      syncBuiltinESMExports()
      setModuleEnabled(moduleRoot, 'race-a', true)
      interleaved = true
    }
    return original.call(this, file, ...args)
  }
  syncBuiltinESMExports()
  try {
    assert.throws(() => setModuleEnabled(moduleRoot, 'race-b', true), /跨模块互斥组/)
  } finally {
    fs.readFileSync = original
    syncBuiltinESMExports()
  }
  assert.equal(interleaved, true, '另一提交发生在预检与锁内读取之间')
  assert.deepEqual(enabledModuleIds(moduleRoot), ['race-a'])
  assert.match(original(config, 'utf8'), /^# keep comment\n/)
  assert.match(original(config, 'utf8'), /custom: stay/)
  setModuleEnabled(moduleRoot, 'race-a', true)
  setModuleEnabled(moduleRoot, 'race-b', false)
  assert.deepEqual(enabledModuleIds(moduleRoot), ['race-a'])
})

test('会话活动按模块和会话隔离，变量变化刷新显示并控制规则读取', async t => {
  const { installRuleActivities } = await import('../../src/runtime/rule-activities.ts')
  const { installSessionActivities } = await import('../../src/runtime/session-activities.ts')
  const { editModuleVariables, readModuleVariables } = await import('../../src/host/module-variables.ts')
  const { default: Storage } = await import('@deepseek-ai/dsh-storage')
  const Json = await import('@deepseek-ai/dsh-storage-json')
  const Domain = await import('@deepseek-ai/dsh-storage-domain')
  const writer = 'bond-panel', reader = 'bond-check'
  const { openSessionVariables } = await import('../../src/host/session-variables.ts')
  const row = { kind: 'activity', activityId: 'bond', variable: 'score', scope: 'global' }
  const dir = installFixture(writer, { id: writer, modules: ['rule-engine'], variables: { score: '0' }, rules: [
    { id: 'display', if: { text: { subject: 'userMessage', keys: ['show'] } }, then: [
      { ...row, id: 'score', state: 'score' },
      { ...row, id: 'warm', state: 'warm', op: 'gte', value: '80', exposeValue: true },
      { ...row, id: 'local', state: 'local', scope: 'session' },
      { ...row, id: 'mark', state: 'mark', variable: 'checkpoint', variableScope: 'session', exposeValue: true },
    ] },
    { id: 'hide', if: { text: { subject: 'userMessage', keys: ['hide'] } }, then: [
      { kind: 'activity', id: 'remove', operation: 'clear', activityId: 'bond', state: 'warm', scope: 'global' },
    ] },
  ] })
  const condition = { moduleId: writer, activityId: 'bond' }
  const rule = (id, activity, text) => ({ id, if: { activity }, then: [
    { id: 'notify', kind: 'inject-text', config: { id, layer: 'pre-step', text, params: { templateEvaluation: true } } },
  ] })
  installFixture(reader, { id: reader, modules: ['rule-engine'], rules: [
    rule('active', { ...condition, match: 'all', state: ['score', 'warm'] }, '{{runtime.get::activity.bond-panel.bond.warm.value}}'),
    rule('private', { ...condition, state: 'score', op: 'gt', value: '0' }, 'PRIVATE'),
  ] })
  let activities, sessionValues
  const ids = [writer, reader]
  const h = await liveAssembly(t, () => ids, async root => {
    await root.use(Storage)
    root.provide('settings', {})
    await root.use(Json, { root: join(moduleRoot, 'activity-data') })
    await root.use(Domain, { backend: 'json' })
    activities = installSessionActivities(root)
    sessionValues = await openSessionVariables(root.storageDomain)
    t.after(() => sessionValues.dispose())
    installRuleActivities(root, moduleRoot, activities, () => ids, () => sessionValues)
  })
  const a = await h.makeAgent('bond-a'), b = await h.makeAgent('bond-b')
  const send = async (agent, text) => (await h.inject(agent, undefined, [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
  ])).messages.map(row => row.content[0].text)
  const states = agent => activities.snapshot(agent.id).items.map(row => [row.state, row.value])
  const score = value => editModuleVariables(dir, { scope: 'module', expectedRevisions: readModuleVariables(dir).revisions, changes: { score: value } })
  await send(a, 'show')
  assert.deepEqual(states(a), [['score', '0'], ['local', '0']], h.warnings.join('\n'))
  assert.deepEqual(states(b), [['score', '0']])
  score('85')
  assert.deepEqual(states(b), [['score', '85'], ['warm', '85']])
  assert.deepEqual(await send(b, 'check'), ['check', '85'])
  score('75')
  assert.deepEqual(await send(b, 'check'), ['check'])
  score(null)
  assert.deepEqual(states(a), [])
  score('80')
  assert.equal(states(a).length, 3)
  await send(b, 'hide')
  assert.deepEqual(states(a), [['score', '80'], ['local', '80']])
  const mark = () => activities.facts(a.id, reader, ids).find(item => item.state === 'mark')?.value
  await sessionValues.edit(dir, a.id, { changes: { 'checkpoint': 'saved' }, expectedRevision: null })
  assert.equal(mark(), 'saved')
  assert.equal(states(a).some(([key]) => key === 'mark'), true)
})

function installFixture(id, definition, files = {}) {
  const dir = join(moduleRoot, id)
  mkdirSync(dir, { recursive: true })
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body)
  const text = JSON.stringify(definition)
  let snapshot
  try { snapshot = loadModuleDefinition(dir) } catch {}
  if (snapshot) commitModuleDefinition(snapshot, text)
  else {
    writeFileSync(join(dir, 'module.yml'), text)
    restoreModuleRules(dir)
  }
  return dir
}

function writeModuleFixture(id, { modules, promptConfigs = [], variables, layerSettings, version }, files) {
  return installFixture(id, {
    id, name: id, modules: [...new Set(modules.map(name => ['prompt-config-engine', 'declared-triggers'].includes(name) ? 'rule-engine' : name))],
    rules: promptConfigs.map(config => fixtureRule(config)),
    ...(variables === undefined ? {} : { variables }),
    ...(layerSettings === undefined ? {} : { layerSettings }),
    ...(version === undefined ? {} : { version }),
  }, files)
}

test('新参数名编辑旧模块保留原拼写，拒绝同义键同时写入', async () => {
  const { saveModuleParams } = await import('../../src/host/write-module.ts')
  const { readLayerSettings } = await import('../../src/host/module-layer-settings.ts')
  const id = 'named-params'
  const dir = writeModuleFixture(id, { modules: ['present-as'], layerSettings: { 'tool-pipeline': { ptcMainMode: 'native' } } })
  assert.equal(loadModuleMetadataSpec(dir).params.mainToolMode, 'native')
  saveModuleParams(moduleRoot, id, { mainToolMode: 'ptc', ptcSubagentMode: 'native' })
  const exported = parse(readModuleDefinitionExport(dir).text)
  assert.deepEqual(exported.layerSettings['tool-pipeline'], { ptcMainMode: 'ptc', subagentToolMode: 'native' })
  assert.throws(() => saveModuleParams(moduleRoot, id, { mainToolMode: 'native', ptcMainMode: 'ptc' }))
  assert.throws(() => readLayerSettings({ 'tool-pipeline': { mainToolMode: 'native', ptcMainMode: 'ptc' } }))
  assert.equal(loadModuleMetadataSpec(dir).params.mainToolMode, 'ptc')
  saveModuleParams(moduleRoot, id, { mainToolMode: '' })
  assert.equal(loadModuleMetadataSpec(dir).params.mainToolMode, undefined)
})

test('捕获人设时保留继承的会话 ID，启动回调只读取和执行一次', async t => {
  const { startRuleAgent } = await import('../fixtures/live-rule-agent.mjs')
  const { installPersonaCapture } = await import('../../src/runtime/persona-registration.ts')
  const { ctx } = await startRuleAgent(t)
  const capture = installPersonaCapture(ctx)
  t.after(() => capture.dispose())
  let reads = 0, calls = 0
  const options = Object.create({ sessionId: 'inherited' }, {
    setup: { enumerable: true, get() { reads++; return () => { calls++ } } },
  })
  let handle
  await ctx.use({ inject: ['agents'], async apply(scope) { handle = await scope.agents.create(options) } })
  t.after(() => handle.dispose())
  assert.deepEqual([handle.agent.session.id, reads, calls], ['inherited', 1, 1])
})

test('部署人设 Volatile 热更新立即反映在继承人设的装配结果，createFromData 同层官方人设被捕获与恢复', async (t) => {
  const { installPersonaCapture } = await import('../../src/runtime/persona-registration.ts')
  const { PERSONA_PREFIX_SECTION } = await import('@deepseek-ai/dsh-system-prompt')
  const root = new Context()
  await root.use(MemorySessionDataService)
  await root.use(SessionProjections)
  const promptFiber = root.use(SystemPrompt, { personaPrefix: 'ROOT-INITIAL', includeHarnessIdentity: false })
  await promptFiber
  await root.use(ToolRuntime)
  await root.use(nativeRegistry)
  root.provide('llm', {})
  const agents = []
  const capturedBase = {
    create: () => { throw new Error('unexpected create') },
    resume: () => { throw new Error('unexpected resume') },
    createFromData: async (data, options) => {
      const agent = { id: data.id, options: {}, session: data.session }
      agent.ctx = createScope(root, agent).ctx
      agents.push(agent)
      await options.setup(agent.ctx, agent)
      await root.serial(scopeTarget(agent, agent), 'agent/created', { agent, source: 'startup' })
      return { agent, dispose: async () => { await agent.ctx.fiber?.dispose?.() } }
    },
    list: () => agents,
  }
  root.provide('agents', capturedBase)
  installPreStepCoordinator(root)
  const personaCapture = installPersonaCapture(root)
  const modDir = installFixture('persona-compat', {
    id: 'persona-compat',
    modules: ['rule-engine'],
    rules: [{ id: 'inherit-complete', then: [{ id: 'p', kind: 'persona', complete: true }] }],
  })
  let enabled = true
  const runtime = createAgentAssembly(root, { moduleRoot, enabledModules: () => enabled ? ['persona-compat'] : [], personaCapture })
  t.after(async () => { await runtime.dispose(); personaCapture.dispose(); await root.fiber.dispose() })

  const volatileSession = await createUnpublishedSession(root, { id: 'volatile-session' })
  const volatileAgent = { id: 'volatile-agent', options: {}, session: volatileSession }
  volatileAgent.ctx = createScope(root, volatileAgent).ctx
  agents.push(volatileAgent)
  await root.serial(scopeTarget(volatileAgent, volatileAgent), 'agent/created', { agent: volatileAgent, source: 'startup' })
  await runtime.settled()

  const firstAssemble = await root.systemPrompt.assemble({ agent: volatileAgent, scope: volatileAgent })
  assert.equal(firstAssemble.sections.find(s => s.name === PERSONA_PREFIX_SECTION)?.text, 'ROOT-INITIAL')
  await promptFiber.update({ personaPrefix: 'ROOT-HOT-UPDATED', includeHarnessIdentity: false })
  const secondAssemble = await root.systemPrompt.assemble({ agent: volatileAgent, scope: volatileAgent })
  assert.equal(secondAssemble.sections.find(s => s.name === PERSONA_PREFIX_SECTION)?.text, 'ROOT-HOT-UPDATED')

  commitModuleDefinition(loadModuleDefinition(modDir), JSON.stringify({
    id: 'persona-compat',
    modules: ['rule-engine'],
    rules: [{ id: 'override', then: [{ id: 'p', kind: 'persona', prefix: 'MODULE-OVERRIDE' }] }],
  }))
  await runtime.refresh('persona-compat')
  const fromDataSession = await createUnpublishedSession(root, { id: 'from-data-session' })
  const handle = await root.agents.createFromData({ id: 'from-data-agent', session: fromDataSession }, {
    setup: async agentCtx => {
      await agentCtx.use({ inject: ['systemPrompt'], apply(sctx) {
        sctx.systemPrompt.section({ name: PERSONA_PREFIX_SECTION, order: 0, text: 'OFFICIAL-SAME-SCOPE' })
      } })
    },
  })
  t.after(() => handle.dispose())
  await runtime.settled()
  const overridden = await root.systemPrompt.assemble({ agent: handle.agent, scope: handle.agent })
  assert.deepEqual(overridden.sections.filter(s => s.name === PERSONA_PREFIX_SECTION).map(s => s.text), ['MODULE-OVERRIDE'])

  enabled = false
  await runtime.refresh()
  const restored = await root.systemPrompt.assemble({ agent: handle.agent, scope: handle.agent })
  assert.deepEqual(restored.sections.filter(s => s.name === PERSONA_PREFIX_SECTION).map(s => s.text), ['OFFICIAL-SAME-SCOPE'])
})
