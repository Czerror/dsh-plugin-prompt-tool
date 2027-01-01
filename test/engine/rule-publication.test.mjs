import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import * as repeatReminder from '@deepseek-ai/dsh-repeat-tool-reminder'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import { parseDocument } from 'yaml'
import { z } from 'zod'
import { registerAction } from '../../src/engine/actions/index.ts'
import { isolatedHome } from '../fixtures/host-harness.mjs'
import { compileRules } from '../../src/engine/rule-spec.ts'
import { startRuleAgent } from '../fixtures/live-rule-agent.mjs'

const source = (moduleId, rules) => ({ moduleId, rules: compileRules(rules, { moduleId }) })
const reply = text => ({ id: 'reply', kind: 'stream-output', mode: 'replace', text })
const fallback = { id: 'fallback', then: [reply('fallback')] }

test('长透传链不会耗尽栈或重复消费下游流', async t => {
  const { runtime, run } = await startRuleAgent(t)
  const actions = Array.from({ length: 10000 }, (_, i) => ({ id: 'pass-' + i, kind: 'stream-output', mode: 'pass' }))
  runtime.replace([source('pass', [{ id: 'chain', then: actions }, fallback])])
  assert.deepEqual(await run(), ['fallback'])
})

test('独立工具动作只放行一次，原样传播下游异常', async t => {
  const { ctx, agent } = await startRuleAgent(t)
  for (const [kind, event, args] of [
    ['tool-gate', 'tools/pre-execute', [{ agent }]],
    ['tool-result', 'tools/post-execute', [{ agent }, { content: [] }]],
  ]) {
    const off = registerAction(agent.ctx, { kind })
    const rejection = new Error('downstream')
    let calls = 0
    const attempt = async () => ctx.waterfall(scopeTarget(agent, agent), event, ...args, () => {
      calls++
      throw rejection
    })
    await assert.rejects(attempt, error => error === rejection)
    assert.equal(calls, 1)
    off()
  }
})

test('停用后复用原编译规则，重新挂载重复调用提醒控制', async t => {
  const { ctx, agent, runtime } = await startRuleAgent(t)
  await ctx.use(repeatReminder, { thresholds: [2, 3, 4] })
  ctx.tools.register({
    name: 'probe', description: 'probe', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'number' }, render: () => [] }, execute: () => 1,
  })
  const rule = { id: 'repeat', then: [{ id: 'limit', kind: 'host-control', capability: 'repeat-tool-reminder', value: true }] }
  const enabled = source('policy', [rule])
  const disabled = source('policy', [{ ...rule, enabled: false }])
  for (const [index, policy] of [enabled, enabled, disabled, enabled].entries()) {
    runtime.replace([policy])
    const toolStep = ToolStep.capture(agent.ctx.tools, agent)
    await agent.ctx.systemPrompt.assemble({ agent, scope: agent, toolStep })
    const result = await agent.ctx.tools.execute({ agent, toolStep, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: 'probe-' + index, name: 'probe', arguments: '{}' }],
    })
    assert.equal(result.results[0].result.value, 1)
    assert.equal(result.additionalContexts.some(message => message.source.kind === 'repeat-tool-reminder'), policy === disabled)
  }
})

test('同轮更新另一条规则保留动作限次，下一轮重新计数', async t => {
  const { agent, runtime, run } = await startRuleAgent(t)
  const publish = text => runtime.replace([source('format', [
    { id: 'limited', then: [{ ...reply('once'), maxPerTurn: 1 }] }, fallback,
    { id: 'resume', then: [{ id: 'resume', kind: 'inject-text', config: { layer: 'turn-stop', text: 'continue', dedupe: 'none' } }] },
    { id: 'other', enabled: false, then: [reply(text)] },
  ])])
  publish('first')
  const off = agent.ctx.on('agent/turn-stopping', () => { off(); publish('second') })
  assert.deepEqual(await run(), ['once', 'fallback'])
  assert.deepEqual(await run(), ['once', 'fallback', 'once', 'fallback'])
})

test('撤回同名重试来源不解除其余来源的冲突约束，最后一个离开后候选接替', async t => {
  const { runtime, reports, run } = await startRuleAgent(t)
  const retry = (id, text) => source(id, [{ id: 'policy', then: [{ id: 'retry', kind: 'request-retry', text }] }])
  const a = retry('a', 'again'), b = retry('b', 'again'), c = retry('c', 'different')
  const output = source('z', [fallback])
  const accepted = () => reports.filter(item => item.ruleId === 'policy' && item.outcome === 'hit').map(item => item.moduleId)
  runtime.replace([a, b, output])
  runtime.replace([b, c, output])
  await run()
  assert.deepEqual(accepted(), ['b'])
  runtime.replace([c, output])
  await run()
  assert.deepEqual(accepted(), ['c'])
})

test('接纳条件随当前请求变化，最近审查缺失或投影停止时否定也不命中', async t => {
  const { ctx, agent, runtime, run, reports } = await startRuleAgent(t)
  const request = () => ctx.waterfall(scopeTarget(agent, agent), 'agent/request', { agent }, async () => ({}))
  const control = (id, condition, patch) => ({ id, if: condition, then: [{ id, kind: 'request-params', patch }] })
  runtime.replace([source('views', [
    control('claim', { admitting: { present: true } }, { maxTokens: 128 }),
    control('review', { not: { autoReview: { kind: 'reviewed' } } }, { temperature: 0.25 }),
    { id: 'persona', then: [{ if: { autoReview: { kind: 'reviewed' } }, then: [
      { id: 'identity', kind: 'persona', stripDefaultIdentity: 'harness' },
    ] }] },
    fallback,
  ])])
  assert.deepEqual(await request(), {})
  assert.ok(reports.some(item => item.ruleId === 'review' && item.outcome === 'unavailable'))
  runtime.prepareAssembly({ agent })
  assert.equal(reports.find(item => item.actionId === 'identity')?.identityOutcome, 'condition-unavailable')
  const schema = z.object({ responses: z.array(z.object({ kind: z.string() })) })
  await ctx.sessionProjections.register({
    key: 'autoReview', stateVersion: 1, stateSchema: schema,
    init: () => ({ responses: [{ kind: 'reviewed' }, { kind: 'exempt' }] }),
    apply(state, event) {
      if (event.type === 'turn/end') throw new Error('stopped')
      return state
    },
    wire: { summary: false, viewSchema: schema, view: state => state },
  })
  assert.deepEqual(await request(), { temperature: 0.25 })
  await run()
  assert.equal(agent.session.requestHeader().config.maxTokens, 128)
  assert.deepEqual(await request(), {})
  assert.ok(reports.some(item => item.ruleId === 'review' && item.outcome === 'unavailable'))
})

test('请求只改有效控制项，保留已选模型和推理强度并报告不适用的字段', async t => {
  const { agent, runtime, run, reports } = await startRuleAgent(t)
  runtime.replace([source('controls', [
    { id: 'limits', then: [{ id: 'change', kind: 'request-params', patch: { provider: 'other', model: 'later', reasoningEffort: 'high', maxTokens: 128 } }] },
    { id: 'temperature', if: { scope: { modelScope: 'flash' } }, then: [{ id: 'temperature', kind: 'request-params', patch: { temperature: 0.25 } }] },
    fallback,
  ])])
  await run()
  const config = agent.session.requestHeader().config
  assert.deepEqual([config.provider, config.model, config.reasoningEffort, config.maxTokens, config.temperature], ['local', 'selected-flash', undefined, 128, 0.25])
  assert.ok(reports.some(item => item.actionId === 'change' && item.outcome === 'unavailable'))
})

for (const [layer, collection, field] of [
  ['system-section', 'sections', 'sectionName'],
  ['runtime-context', 'contexts', 'contextName'],
]) {
  test(`${layer} 按配置顺序合并相邻文本，同名来源可独立撤回`, async t => {
    const { agent, runtime } = await startRuleAgent(t)
    const entries = async () => (await agent.ctx.systemPrompt.assemble({ agent, scope: agent }))[collection]
    const initial = new Set((await entries()).map(entry => entry.name))
    const contributions = async () => (await entries()).filter(entry => !initial.has(entry.name))
    const texts = async () => (await contributions()).map(entry => entry.text)
    const insert = (id, order, name) => ({ id, then: [{ id: 'insert', kind: 'inject-text',
      config: { layer, order, text: id, mergeMode: 'merged', params: name ? { [field]: name } : {} } }] })
    const publish = (moduleId, ...rules) => ({ moduleId, rules: compileRules(rules, { moduleId, configOrder: { A: 10, B: 20, C: 30 } }) })
    runtime.replace([publish('b', insert('B', 25)), publish('a', insert('A', 15), insert('C', 15))])
    assert.deepEqual(await texts(), ['A', 'B', 'C'])
    const a = publish('a', insert('A', 15, 'shared'))
    const b = publish('b', insert('B', 15, 'shared'))
    runtime.replace([b, a])
    assert.deepEqual(await texts(), ['A\n\nB'])
    runtime.replace([b])
    assert.deepEqual(await texts(), ['B'])
    const c = publish('c', insert('C', 15, 'shared'))
    runtime.replace([c, publish('b', insert('B', 15)), a])
    assert.deepEqual(await texts(), ['A', 'B', 'C'])
    runtime.replace([c])
    assert.deepEqual((await contributions()).map(({ name, text }) => [name, text]), [['shared', 'C']])
  })
}

test('同名运行上下文中各模块的记忆按实际快照独立确认投递', async t => {
  const { moduleRoot } = isolatedHome('memory-context-')
  const { installMemoryRuntime } = await import('../../src/runtime/memory-runtime.ts')
  const { restoreModuleRules } = await import('../../src/host/module-slices.ts')
  const { ctx, agent, runtime, run } = await startRuleAgent(t)
  const ids = ['a', 'b']
  for (const id of ids) {
    const dir = join(moduleRoot, id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'module.yml'), JSON.stringify({ id, modules: ['module-data'], rules: [] }))
    restoreModuleRules(dir)
  }
  const observation = installMemoryRuntime(ctx, { root: moduleRoot }, () => ids, () => undefined)
  const insert = config => ({ id: 'row', then: [{ id: 'insert', kind: 'inject-text',
    config: { layer: 'runtime-context', mergeMode: 'merged', params: { contextName: 'shared' }, ...config } }] })
  runtime.replace([...ids.map(id => source(id, [insert({ strategy: 'placeholder', fill: 'memory-context', text: id })])),
    source('c', [insert({ text: 'ordinary' }), fallback])])
  await run()
  const snapshot = agent.session.snapshotEvents().findLast(event => event.type === 'user/message' && event.data.source.kind === 'runtime-context')
  for (const id of ids) {
    const delivered = observation.check({ agent }, id).checks.find(check => check.name === 'context-delivered')
    assert.equal(delivered.observedAt, new Date(snapshot.time).toISOString())
  }
})

test('切换同模块的其他规则保留系统段的注册顺位，诊断仍使用装配时的设置版本', async t => {
  const { moduleRoot } = isolatedHome('rule-order-')
  const { createAgentAssembly } = await import('../../src/runtime/agent-assembly.ts')
  const { restoreModuleRules } = await import('../../src/host/module-slices.ts')
  const { readModuleRules, editModuleRules } = await import('../../src/host/module-rules.ts')
  const { ctx, agent } = await startRuleAgent(t)
  const id = 'order'
  const dir = join(moduleRoot, id)
  const section = { id: 'section', then: [
    { id: 'insert', kind: 'inject-text', config: { layer: 'system-section', text: 'initial' } },
    { id: 'limit', kind: 'request-params', patch: { maxTokens: 128 } },
  ] }
  const extra = { id: 'other', then: [{ id: 'pass', kind: 'stream-output' }] }
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'module.yml'), JSON.stringify({ id, capabilities: [{ use: 'plugin.rules' }], rules: [extra, section] }))
  restoreModuleRules(dir)
  const assembly = createAgentAssembly(ctx, { moduleRoot, enabledModules: () => [id] })
  t.after(() => assembly.dispose())
  await assembly.settled()
  const sections = async () => (await agent.ctx.systemPrompt.assemble({ agent, scope: agent, modelSelection: agent.model.current() })).sections
  const registered = (await sections()).find(entry => entry.text === 'initial')
  assert.ok(registered)
  const release = agent.ctx.systemPrompt.section({ name: registered.name, order: registered.order, text: 'later' })
  const visible = async () => (await sections()).find(entry => entry.name === registered.name)?.text
  assert.equal(await visible(), 'later')
  const before = readModuleRules(dir)
  const request = next => ctx.waterfall(scopeTarget(agent, agent), 'agent/request', { agent }, next)
  const pending = request(async () => {
    const saved = editModuleRules(dir, { expectedRevisions: before.revisions,
      edits: [{ previousId: extra.id, settingsChanged: true, rule: { ...extra, enabled: false } }] })
    assert.notEqual(saved.revisions.settings, before.revisions.settings)
    await assembly.refresh(id)
    return {}
  })
  assert.equal((await pending).maxTokens, 128)
  const revision = () => assembly.ruleDiagnostics().records.find(item => item.channel === 'request:controls')?.definitionRevision
  assert.equal(revision(), before.revisions.rules.section + ':' + before.revisions.settings)
  await request(async () => ({}))
  const after = readModuleRules(dir)
  assert.equal(revision(), after.revisions.rules.section + ':' + after.revisions.settings)
  assert.equal(await visible(), 'later')
  release()
  assert.equal(await visible(), 'initial')
})

test('模块与动作按同一 Agent 判定独占系统段，仅拒绝同一受众的多段声明', async t => {
  const { moduleRoot } = isolatedHome('section-owners-')
  const { createAgentAssembly } = await import('../../src/runtime/agent-assembly.ts')
  const { restoreModuleRules } = await import('../../src/host/module-slices.ts')
  const { ctx, agent } = await startRuleAgent(t)
  const install = (id, moduleAudience, sectionAudience) => {
    const dir = join(moduleRoot, id)
    mkdirSync(dir, { recursive: true })
    const config = { layer: 'system-section', params: { complete: true }, text: id, audience: sectionAudience }
    writeFileSync(join(dir, 'module.yml'), JSON.stringify({
      id, capabilities: [{ use: 'plugin.rules', audience: moduleAudience }],
      rules: [{ id: 'section', then: [{ id: 'insert', kind: 'inject-text', config }] }],
    }))
    restoreModuleRules(dir)
  }
  install('leader', 'main')
  install('worker', undefined, 'subagent')
  install('duplicate', 'main')
  const child = (await ctx.agents.create({ sessionId: 'child', meta: { delegationDepth: 1 },
    agentOptions: { provider: 'local', model: 'fixture', subagentDepth: 1 } })).agent
  const enabled = ['leader', 'worker']
  const assembly = createAgentAssembly(ctx, { moduleRoot, enabledModules: () => enabled })
  t.after(() => assembly.dispose())
  await assembly.settled()
  await assembly.refresh()
  const sections = async target => (await target.ctx.systemPrompt.assemble({ agent: target, scope: target, modelSelection: target.model.current() }))
    .sections.filter(section => section.complete).map(section => section.text)
  assert.deepEqual(await sections(agent), ['leader'])
  assert.deepEqual(await sections(child), ['worker'])
  enabled.push('duplicate')
  const file = join(moduleRoot, 'duplicate', 'rules', 'section.yml')
  const original = readFileSync(file)
  writeFileSync(file, 'id: [')
  await assert.rejects(assembly.refresh())
  assert.equal(assembly.publicationFailures('duplicate')[0]?.moduleId, 'duplicate')
  writeFileSync(file, original)
  await assert.rejects(assembly.refresh())
  assert.deepEqual(assembly.publicationFailures('duplicate').map(issue => issue.moduleId), [undefined])
  assert.deepEqual(await sections(agent), ['leader'])
  assert.deepEqual(await sections(child), ['worker'])
})

test('模块共享搜索工具并独立撤回，停用工具只影响指定受众的后续声明', async t => {
  const { moduleRoot } = isolatedHome('registered-tools-')
  const { createAgentAssembly } = await import('../../src/runtime/agent-assembly.ts')
  const { restoreModuleRules, commitModuleDefinition, loadModuleDefinition } = await import('../../src/host/module-slices.ts')
  const { ctx, agent } = await startRuleAgent(t)
  const child = (await ctx.agents.create({ sessionId: 'worker', meta: { delegationDepth: 1 },
    agentOptions: { provider: 'local', model: 'baseline', subagentDepth: 1 } })).agent
  const enabled = ['a', 'b']
  for (const id of [...enabled, 'child-policy']) {
    const dir = join(moduleRoot, id)
    mkdirSync(dir, { recursive: true })
    const declaration = id === 'child-policy'
      ? { use: 'plugin.unlock-tools', mode: 'disable', audience: 'subagent' }
      : { use: 'plugin.unlock-tools' }
    writeFileSync(join(dir, 'module.yml'), JSON.stringify({ id, name: id, capabilities: [declaration], rules: [] }))
    restoreModuleRules(dir)
  }
  const assembly = createAgentAssembly(ctx, { moduleRoot, enabledModules: () => enabled })
  t.after(() => assembly.dispose())
  await assembly.settled()
  await assembly.refresh()
  const registered = ctx.tools.get('unlock_tools', agent)
  assert.ok(registered)
  assert.ok(ctx.tools.get('unlock_tools', child))
  assert.equal(assembly.capabilityStatus('a').find(status => status.agentId === agent.id)?.state, 'mounted')
  enabled.shift()
  await assembly.refresh()
  assert.equal(ctx.tools.get('unlock_tools', agent), registered)
  const visible = async target => {
    const toolStep = ToolStep.capture(target.ctx.tools, target)
    const result = await target.ctx.systemPrompt.assemble({ agent: target, scope: target, toolStep, modelSelection: target.model.current() })
    return result.tools.some(tool => tool.name === 'unlock_tools')
  }
  enabled.push('child-policy')
  await assembly.refresh()
  assert.equal(await visible(agent), true)
  assert.equal(await visible(child), false)
  enabled.pop()
  await assembly.refresh()
  assert.equal(await visible(child), true)
  const edit = (id, capabilities, moduleConfigs) =>
    commitModuleDefinition(loadModuleDefinition(join(moduleRoot, id)), JSON.stringify({ id, capabilities, moduleConfigs }))
  const presentation = mode => ({ use: 'plugin.presentation', with: { mode } })
  const search = { use: 'plugin.unlock-tools' }
  edit('b', [search, presentation('native')])
  edit('child-policy', [search], { 'unlock-tools': { enabled: false } })
  enabled.push('child-policy')
  await assembly.refresh()
  assert.equal(await visible(child), true)
  edit('child-policy', [{ ...search, mode: 'disable', audience: 'subagent' }, presentation('ptc')])
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(assembly.refresh(), AggregateError)
    assert.equal(await visible(agent), true)
    assert.equal(await visible(child), false)
    assert.equal(ctx.tools.get('unlock_tools', agent), registered)
  }
  enabled.pop()
  await assembly.refresh()
  assert.equal(await visible(child), true)
  enabled.pop()
  await assembly.refresh()
  assert.equal(ctx.tools.get('unlock_tools', agent), undefined)
  assert.equal(ctx.tools.get('unlock_tools', child), undefined)
})

test('候选冲突不能恢复已停用的来源，局部编辑保留其余工具定义并拒绝循环委派', async t => {
  const { moduleRoot } = isolatedHome('tool-owners-')
  const { createAgentAssembly } = await import('../../src/runtime/agent-assembly.ts')
  const { restoreModuleRules, commitModuleDefinition, loadModuleDefinition } = await import('../../src/host/module-slices.ts')
  const { ctx, agent } = await startRuleAgent(t)
  const tool = (id, target) => ({
    id, name: id, description: id, parameters: {},
    output: { schema: { type: 'object', additionalProperties: true } },
    execute: target ? { kind: 'delegate', tool: target } : { kind: 'fs', action: 'read', path: 'note.md' },
  })
  const install = (id, customTools) => {
    const dir = join(moduleRoot, id)
    mkdirSync(dir, { recursive: true })
    const definition = { id, name: id, modules: [], customTools }
    writeFileSync(join(dir, 'module.yml'), JSON.stringify(definition))
    restoreModuleRules(dir)
    return tools => commitModuleDefinition(loadModuleDefinition(dir), JSON.stringify({ ...definition, customTools: tools }))
  }
  install('disabled', [tool('retired')])
  const edit = install('primary', [tool('one'), tool('two')])
  install('duplicate', [tool('one')])
  let enabled = ['disabled', 'primary']
  const assembly = createAgentAssembly(ctx, { moduleRoot, enabledModules: () => enabled })
  t.after(() => assembly.dispose())
  await assembly.settled()
  const get = name => ctx.tools.get(name, agent)
  const one = get('one')
  assert.ok(one && get('retired'))
  enabled = ['primary', 'duplicate']
  await assert.rejects(assembly.refresh())
  assert.equal(get('retired'), undefined)
  assert.deepEqual(assembly.moduleIds(agent.id), ['primary'])
  enabled = ['primary']
  edit([tool('one'), tool('two', 'one')])
  await assembly.refresh()
  assert.equal(get('one'), one)
  edit([tool('one', 'two'), tool('two', 'one')])
  await assert.rejects(assembly.refresh())
  assert.equal(get('one'), one)
})

test('单项撤权先于其他能力的冲突检测，回退和重试均不恢复已撤工具', async t => {
  const { moduleRoot } = isolatedHome('revoke-capability-')
  const { createAgentAssembly } = await import('../../src/runtime/agent-assembly.ts')
  const { restoreModuleRules, commitModuleDefinition, loadModuleDefinition } = await import('../../src/host/module-slices.ts')
  const { ctx, agent } = await startRuleAgent(t)
  const presentation = mode => ({ use: 'plugin.presentation', with: { mode } })
  const setup = (id, capabilities, initialRules = []) => {
    const dir = join(moduleRoot, id)
    mkdirSync(dir, { recursive: true })
    const content = (rows, rules = []) => JSON.stringify({ id, capabilities: [...rows, { use: 'plugin.rules' }], rules })
    writeFileSync(join(dir, 'module.yml'), content(capabilities, initialRules))
    restoreModuleRules(dir)
    return (rows, rules) => commitModuleDefinition(loadModuleDefinition(dir), content(rows, rules))
  }
  const todo = { use: 'official.todo' }
  const section = { id: 'section', then: [{ id: 'insert', kind: 'inject-text', config: { layer: 'system-section', text: 'WITHDRAWN' } }] }
  const edit = setup('primary', [todo, { use: 'plugin.unlock-tools' }], [section])
  setup('other', [presentation('native')])
  setup('pending', [{ use: 'official.present', mode: 'inherit' }])
  const assembly = createAgentAssembly(ctx, { moduleRoot, enabledModules: () => ['primary', 'other', 'pending'] })
  t.after(() => assembly.dispose())
  await assembly.settled()
  const lookup = name => ctx.tools.get(name, agent)
  const unchanged = lookup('unlock_tools')
  assert.ok(lookup('todo_write') && unchanged)
  const hasSection = async () => (await agent.ctx.systemPrompt.assemble({ agent, scope: agent, modelSelection: agent.model.current() }))
    .sections.some(entry => entry.text === 'WITHDRAWN')
  assert.ok(await hasSection())
  const disabled = { ...todo, mode: 'disable' }
  for (const remaining of [[{ ...section, enabled: false }], []]) {
    edit([todo, { use: 'plugin.unlock-tools' }], [section])
    await assembly.refresh()
    assert.ok(await hasSection())
    edit([disabled, { use: 'plugin.unlock-tools' }, presentation('ptc')], remaining)
    await assert.rejects(assembly.refresh())
    assert.equal(lookup('todo_write'), undefined)
    assert.equal(await hasSection(), false)
    assert.equal(lookup('unlock_tools'), unchanged)
    await assert.rejects(assembly.refresh())
    assert.equal(lookup('todo_write'), undefined)
  }
  edit([disabled, { use: 'plugin.unlock-tools' }])
  await assembly.refresh()
  assert.equal(lookup('todo_write'), undefined)
  assert.ok(assembly.moduleGenerations('primary')[0].generation)
  assert.equal(assembly.capabilityStatus('pending')[0].state, 'waiting')
  assert.equal(assembly.moduleGenerations('pending')[0].generation, undefined)
  edit([todo, { use: 'plugin.unlock-tools' }])
  await assembly.refresh()
  assert.ok(lookup('todo_write'))
  edit([disabled, { use: 'plugin.unlock-tools' }], [fallback])
  writeFileSync(join(moduleRoot, 'primary', 'rules', 'fallback.yml'), 'id: fallback\nthen: [{id: bad, kind: unknown-action}]\n')
  await assert.rejects(assembly.refresh(), /unknown-action/)
  assert.equal(!!lookup('todo_write'), false, '规则编译失败不能恢复明确撤回的能力')
  assert.equal(lookup('unlock_tools'), unchanged)
  assert.equal(assembly.moduleGenerations('primary')[0].generation, undefined)
  writeFileSync(join(moduleRoot, 'primary', 'rules', 'fallback.yml'), JSON.stringify(fallback))
  edit([todo, { use: 'plugin.unlock-tools' }])
  await assembly.refresh()
  assert.ok(lookup('todo_write'))
  const settings = join(moduleRoot, 'primary', 'rules', '_settings.yml')
  const doc = parseDocument(readFileSync(settings, 'utf8'))
  doc.setIn(['module', 'capabilities', 0, 'mode'], 'disable')
  doc.setIn(['module', 'customTools'], [{}])
  writeFileSync(settings, doc.toString())
  await assert.rejects(assembly.refresh(), /customTools/)
  assert.equal(!!lookup('todo_write'), false, '无效自定义工具不能恢复已停用的官方能力')
  assert.equal(lookup('unlock_tools'), unchanged)
  assert.equal(assembly.moduleGenerations('primary')[0].generation, undefined)
  doc.deleteIn(['module', 'customTools'])
  for (const [path, value] of [
    [['module', 'capabilities', 1, 'with'], { invalidOption: true }],
    [['module', 'modules'], ['missing-local-row']],
  ]) {
    doc.deleteIn(['module', 'capabilities', 0, 'mode'])
    writeFileSync(settings, doc.toString())
    await assembly.refresh()
    assert.ok(lookup('todo_write'))
    doc.setIn(['module', 'capabilities', 0, 'mode'], 'disable')
    doc.setIn(path, value)
    writeFileSync(settings, doc.toString())
    await assert.rejects(assembly.refresh(), AggregateError)
    assert.equal(!!lookup('todo_write'), false, '无法验证模块声明时不能恢复旧能力')
    assert.equal(assembly.moduleIds(agent.id).includes('primary'), false)
    assert.ok(assembly.moduleGenerations('other')[0].generation)
    doc.deleteIn(path)
    writeFileSync(settings, doc.toString())
    await assembly.refresh('primary')
    assert.ok(lookup('unlock_tools'))
    assert.equal(lookup('todo_write'), undefined)
  }
})

test('旧模块移除工具配置后保留审批和其他隐式能力，刷新与重启不恢复工具', async t => {
  const { moduleRoot } = isolatedHome('remove-legacy-tools-')
  const { createAgentAssembly } = await import('../../src/runtime/agent-assembly.ts')
  const { restoreModuleRules, loadModuleDefinition } = await import('../../src/host/module-slices.ts')
  const { removeModuleCapability, readModuleCapabilities } = await import('../../src/host/module-capabilities.ts')
  const { ctx, agent } = await startRuleAgent(t, moduleRoot)
  const dir = join(moduleRoot, 'legacy')
  const customTools = [{ id: 'legacy_read', description: 'read', parameters: {}, output: { schema: { type: 'object', additionalProperties: true } },
    execute: { kind: 'fs', action: 'read', path: 'local.md' } }]
  const layerSettings = { 'tool-pipeline': { customToolApprovalKinds: ['fs'] } }
  const moduleConfigs = { 'tool-config-engine': { requireApproval: ['delegate'] } }
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'module.yml'), JSON.stringify({ id: 'legacy', modules: ['tool-config-engine'], rules: [fallback], customTools, layerSettings, moduleConfigs }))
  restoreModuleRules(dir)
  const start = () => createAgentAssembly(ctx, { moduleRoot, enabledModules: () => ['legacy'] })
  let assembly = start()
  t.after(() => assembly.dispose())
  await assembly.settled()
  assert.ok(ctx.tools.get('legacy_read', agent))
  assert.equal(removeModuleCapability(dir, 'tool-config-engine').changed, true)
  await assembly.refresh()
  assert.equal(ctx.tools.get('legacy_read', agent), undefined)
  const { source } = loadModuleDefinition(dir)
  assert.deepEqual(source.customTools, customTools)
  assert.deepEqual(source.layerSettings, layerSettings)
  assert.deepEqual(source.moduleConfigs, moduleConfigs)
  assert.deepEqual(new Set(readModuleCapabilities(dir).capabilities.map(row => row.use)), new Set(['plugin.rules', 'plugin.skill-search']))
  await assembly.dispose()
  assembly = start()
  await assembly.settled()
  assert.equal(ctx.tools.get('legacy_read', agent), undefined)
})

test('目录移除已限定受众和审批的工具后，保留的工具定义及参数不能自行重新授权', async t => {
  const { moduleRoot } = isolatedHome('remove-custom-')
  const { createAgentAssembly } = await import('../../src/runtime/agent-assembly.ts')
  const { restoreModuleRules, loadModuleDefinition, commitModuleDefinition } = await import('../../src/host/module-slices.ts')
  const { replaceModuleCapabilities } = await import('../../src/host/module-capabilities.ts')
  const { ctx, agent } = await startRuleAgent(t, moduleRoot)
  const dir = join(moduleRoot, 'custom')
  mkdirSync(dir, { recursive: true })
  const mainOnly = { use: 'plugin.custom-tools', audience: 'main', with: { requireApproval: ['fs'] } }
  const read = { id: 'read_fixture', description: 'fixture', parameters: {}, output: { schema: { type: 'object', additionalProperties: true } },
    execute: { kind: 'fs', action: 'read', path: 'local.md' } }
  const mainRules = { use: 'plugin.rules', audience: 'main' }
  const section = { id: 'scoped', then: [{ id: 'insert', kind: 'inject-text', config: { layer: 'system-section', text: 'SCOPED' } }] }
  writeFileSync(join(dir, 'module.yml'), JSON.stringify({ id: 'custom', capabilities: [mainOnly, mainRules], rules: [section],
    layerSettings: { 'tool-pipeline': { customToolApprovalKinds: ['shell'] } } }))
  restoreModuleRules(dir)
  const child = (await ctx.agents.create({ sessionId: 'other', meta: { delegationDepth: 1 },
    agentOptions: { provider: 'local', model: 'fixture', subagentDepth: 1 } })).agent
  const enabled = ['custom']
  const start = () => createAgentAssembly(ctx, { moduleRoot, enabledModules: () => enabled })
  let assembly = start()
  t.after(() => assembly.dispose())
  await assembly.settled()
  const visible = () => [agent, child].map(owner => !!ctx.tools.get('read_fixture', owner))
  const status = assembly.capabilityStatus('custom').find(row => row.use === 'plugin.custom-tools')
  assert.equal(status?.state, 'disabled')
  assert.ok(status.detail)
  assert.deepEqual(visible(), [false, false])
  const initial = loadModuleDefinition(dir)
  initial.doc.set('customTools', [read])
  commitModuleDefinition(initial, initial.doc)
  await assembly.refresh()
  const injected = () => Promise.all([agent, child].map(async owner =>
    (await owner.ctx.systemPrompt.assemble({ agent: owner, scope: owner, modelSelection: owner.model.current() }))
      .sections.some(entry => entry.text === 'SCOPED')))
  const replace = async capabilities => {
    replaceModuleCapabilities(dir, capabilities, loadModuleDefinition(dir).revision)
    await assembly.refresh()
  }
  assert.deepEqual(visible(), [true, false])
  assert.deepEqual(await injected(), [true, false])
  await replace([])
  assert.deepEqual(visible(), [false, false])
  assert.deepEqual(await injected(), [false, false])
  assert.deepEqual(loadModuleDefinition(dir).source.customTools, [read])
  await assembly.dispose()
  assembly = start()
  await assembly.settled()
  assert.deepEqual(visible(), [false, false])
  assert.deepEqual(await injected(), [false, false])
  await replace([{ use: 'plugin.custom-tools', mode: 'disable' }, { use: 'plugin.rules', mode: 'disable', audience: 'subagent' }])
  assert.deepEqual(visible(), [false, false])
  assert.deepEqual(await injected(), [false, false])
  await replace([mainOnly, mainRules])
  assert.deepEqual(visible(), [true, false])
  assert.deepEqual(await injected(), [true, false])

  const preset = join(moduleRoot, 'native')
  mkdirSync(preset)
  const presentation = mode => ({ use: 'plugin.presentation', with: { mode } })
  writeFileSync(join(preset, 'module.yml'), JSON.stringify({ id: 'native', capabilities: [presentation('native')] }))
  restoreModuleRules(preset)
  enabled.push('native')
  writeFileSync(join(moduleRoot, 'local.md'), 'fixture')
  const execute = async () => (await ctx.tools.execute({ agent, signal: AbortSignal.timeout(3000), calls: [
    { type: 'tool-call', id: 'read', name: 'read_fixture', arguments: '{}' },
  ] })).results[0].result.value
  await replace([{ use: 'plugin.custom-tools', audience: 'main' }, mainRules])
  assert.equal((await execute()).content, 'fixture')
  await assert.rejects(replace([mainOnly, mainRules, presentation('ptc')]), /plugin.presentation/)
  const denied = await execute()
  assert.equal(denied.ok, false)
  assert.equal(denied.content, undefined)
  assert.deepEqual(visible(), [true, false])
})
