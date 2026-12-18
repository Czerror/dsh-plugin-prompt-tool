import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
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

const resolvePeer = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-agent-loop'))
const peer = name => import(pathToFileURL(resolvePeer.resolve('@deepseek-ai/dsh-' + name)).href)

async function harness(t, native = true) {
  const root = new Context()
  t.after(() => root.fiber.dispose())
  for (const plugin of [MemorySessionDataService, SessionProjections, SystemPrompt, Tools]) await root.plugin(plugin)
  if (native) await root.plugin(Native)
  const key = {}
  const { ctx } = createScope(root, key)
  const states = []
  const mount = driver => ctx.plugin({ inject: driver.services, apply: scope => driver.apply(scope, driver.config,
    { agent: key, report: state => { states.push(state) } }) })
  return { root, ctx, key, states, mount }
}

test('模块能力声明独立生效，未知驱动和越界工具在装配前拒绝', () => {
  const facts = resolveModuleFacts({ id: 'fixture', capabilities: [{ use: 'plugin.unlock-tools' }] }, {})
  assert.deepEqual(facts.effectiveModules, ['unlock-tools'])
  for (const entry of [
    { use: '../external' },
    { use: 'plugin.custom-tools', with: { requireApproval: 'shell' } },
    { use: 'plugin.custom-tools', with: { requireApproval: ['process'] } },
    { use: 'plugin.presentation', with: { mode: 'external' } },
    { use: 'plugin.git-bash', with: { timeoutMs: 'oops' } },
    { use: 'plugin.git-bash', with: { bashPath: 'custom' } },
    { use: 'plugin.instruction-hint', with: { includeSubagents: 'false' } },
    { use: 'plugin.instruction-hint', with: { promoteOn: 'invalid' } },
    { use: 'plugin.retrieval', with: { sessions: [false] } },
    { use: 'plugin.generation-recovery', with: { mainRecoveryLimit: 1001 } },
    { use: 'plugin.soul-maintenance', with: { pressureThresholds: [0.4, 0.2, 0.7] } },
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
  const params = resolveModuleParams(spec, {})
  const facts = resolveModuleFacts(spec, params)
  const providers = await prepareCapabilities(selectCapabilities(spec, facts, []), tmpdir())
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
  const params = resolveModuleParams(spec, {})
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
  return prepareCapabilities(selectCapabilities(spec, resolveModuleFacts(spec, {}), []), tmpdir())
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
  const global = await root.plugin(preset, { allowParallelInProgress: true })
  const inherited = root.tools.get('todo_write')
  assert.ok(inherited)
  const reused = await mount(todo)
  assert.equal(states.at(-1), 'inherited')
  assert.equal(root.tools.get('todo_write', key), inherited)
  await global.dispose()
  await t.waitFor(() => assert.equal(states.at(-1), 'mounted'))
  assert.notEqual(root.tools.get('todo_write', key), inherited)
  await reused.dispose()
  await root.plugin(preset, { allowParallelInProgress: true })
  ctx.get('tools').restrict({ deny: ['todo_write'] })
  await mount(todo)
  assert.equal(root.tools.get('todo_write', key), undefined)
  assert.equal(states.at(-1), 'conflict')
})

test('模型适配器变化同时失效工作台目录和推理档位，晚到的旧结果不能覆盖新值', async t => {
  const { default: Llm, LlmAdapter } = await import('@deepseek-ai/dsh-llm')
  const { invalidateModelCatalog, listAdvertisedModels, refreshModelReasoning } = await import('../../src/runtime/models.ts')
  const { buildEffortOptions } = await import('../../src/client/features/models/model-options.ts')
  const root = new Context()
  t.after(() => root.fiber.dispose())
  await root.plugin(Llm)
  let scope, version = 'old'
  await root.inject(['llm'], ctx => { scope = ctx })
  const delayed = Promise.withResolvers()
  class Local extends LlmAdapter {
    async listModels(provider) { return [{ provider, id: version, name: version }] }
    async resolveModel(provider, id) {
      const level = version
      if (id === 'late' && level === 'old') await delayed.promise
      return { provider, id, name: id, reasoning: { efforts: [{ id: level, name: level }] } }
    }
  }
  const registration = root.llm.registerAdapter(['sample'], new Local())
  const effort = model => refreshModelReasoning(scope, 'sample', model)
  assert.deepEqual(await listAdvertisedModels(scope), { sample: ['old'] })
  assert.equal((await effort('selected')).efforts[0].id, 'old')
  const late = effort('late')
  version = 'new'
  registration.replace(['sample'])
  invalidateModelCatalog(root)
  delayed.resolve()
  assert.deepEqual(await listAdvertisedModels(scope), { sample: ['new'] })
  assert.equal((await effort('selected')).efforts[0].id, 'new')
  await late
  assert.equal((await effort('late')).efforts[0].id, 'new')
  assert.deepEqual(buildEffortOptions(await effort('selected'), 'new', key => key).map(option => option.value), ['', 'new'])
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
  for (const name of ['fs-local', 'working-directory']) await root.plugin((await peer(name)).default)
  const [driver] = await prepare({ use: 'official.subagent', with: { modelSelection: true, modelDiscovery: true } })
  const owner = await mount(driver)
  assert.equal(states.at(-1), 'waiting')
  assert.equal(root.tools.get('list_subagent_models', key), undefined)
  const service = await root.plugin((await peer('subagent')).default)
  await t.waitFor(() => assert.ok(root.tools.get('list_subagent_models', key)))
  assert.equal(root.tools.get('subagent', key), undefined)
  const provider = await root.plugin(Spawn, { providerName: 'spawn' })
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
  for (const plugin of [(await peer('fs-local')).default, LocalSubprocessRuntime, LocalSandboxProvider]) await root.plugin(plugin)
  await root.plugin(SandboxPolicyService, { workspaceRoot: tmpdir() })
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
  const runtime = await root.plugin(NodePtcRuntime)
  await t.waitFor(() => assert.equal(states.at(-1), 'mounted'))
  assert.ok(root.tools.get('run_code', key))
  await runtime.dispose()
  assert.equal(states.at(-1), 'waiting')
  await root.plugin(NodePtcRuntime)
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
  const owner = await root.plugin(Native)
  await t.waitFor(() => assert.equal(states.at(-1), 'mounted'))
  const tool = root.tools.get('todo_write', key)
  assert.ok(tool)
  assert.equal(states.at(-1), 'mounted')
  await owner.dispose()
  assert.equal(states.at(-1), 'waiting')
  await root.plugin(Native)
  assert.equal(root.tools.get('todo_write', key), tool)
  assert.equal(states.at(-1), 'mounted')
})

test('委派工具共用预设提供的模型发现，原提供者卸载后接管并释放', async t => {
  const { root, key, states, mount } = await harness(t)
  for (const name of ['fs-local', 'working-directory', 'subagent']) await root.plugin((await peer(name)).default)
  await root.plugin(Spawn, { providerName: 'spawn' })
  const preset = await root.plugin(await peer('tool-subagent'), {
    provider: 'spawn', toolName: 'preset_delegate', modelDiscovery: true,
  })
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
  for (const name of ['fs-local', 'working-directory', 'subagent']) await root.plugin((await peer(name)).default)
  await root.plugin(await peer('tool-subagent'), { provider: 'spawn' })
  const [driver] = await prepare({ use: 'official.subagent', with: { modelSelection: true } })
  await mount(driver)
  assert.equal(states.at(-1), 'waiting')
  await root.plugin(Spawn, { providerName: 'spawn' })
  assert.equal(root.tools.get('subagent', key), root.tools.get('subagent'))
  assert.equal(states.at(-1), 'conflict')
})
