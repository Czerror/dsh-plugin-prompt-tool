import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { createLiveSession, createUnpublishedSession, MemorySessionDataService, replaySessionFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import SessionDataPersisted from '@deepseek-ai/dsh-session-data-persisted'
import * as SessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionStore, { Session } from '@deepseek-ai/dsh-session-store'
import { startRuleAgent } from '../fixtures/live-rule-agent.mjs'
import { installPreStepCoordinator } from '../../src/runtime/pre-step-coordinator.ts'
import { compileRulePlan, compileRules, getRuleEditorMeta, instantiateCompiledRules } from '../../src/engine/rule-spec.ts'
import { compileWhen } from '../../src/engine/conditions/index.ts'
import { selectContextActivation } from '../../src/engine/context-activation.ts'
import { interpolateVariables } from '../../src/engine/interpolate.ts'
import { registerAction } from '../../src/engine/actions/index.ts'
import { auxiliaryDispatches } from '../../src/engine/auxiliary-dispatch.ts'
import { createRuleRuntime, mountRuleSources } from '../../src/engine/rule-runtime.ts'
import { ruleFrame, ruleMatches, actionMatches } from '../../src/engine/conditions/evaluation.ts'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function harness(services = {}) {
  const events = new Map()
  const effects = []
  const warnings = []
  const infos = []
  const ctx = {
    get: name => services[name],
    logger: {
      warn(message) { warnings.push(message) },
      info(message) { infos.push(message) },
    },
    on(name, handler, options) {
      const list = events.get(name) ?? []; events.set(name, list)
      if (options?.prepend) list.unshift(handler); else list.push(handler)
      return () => { const at = list.indexOf(handler); if (at >= 0) list.splice(at, 1) }
    },
    effect(callback) { const dispose = callback(); if (typeof dispose === 'function') effects.push(dispose); return dispose },
  }
  return { ctx, events, effects, warnings, infos, async emit(name, ...args) {
    for (const handler of (events.get(name) ?? []).slice()) await handler(...args)
  }, run(name, args, terminal) {
    const list = (events.get(name) ?? []).slice()
    const invoke = i => i === list.length ? terminal() : list[i](...args, () => invoke(i + 1))
    return invoke(0)
  } }
}
const actor = () => ({ session: { id: 'session', header: {}, snapshotEvents: () => [] }, options: { model: 'deepseek-chat' } })
const textAction = (id, text, extra = {}) => ({ id, kind: 'inject-text', config: { id, layer: 'pre-step', text, ...extra } })

test('统一规则：条件注入复用批处理，未命中不占去重，多个动作合并且只判定一次', async () => {
  const rules = compileRules([{ id: 'notices', name: '合并提示', then: [
    textAction('a', undefined, { mergeMode: 'merged', dedupe: 'batch', templateFile: 'notice.yml' }),
    { id: 'hide', kind: 'instruction-policy', fileIds: ['README.md'], waterfallPosition: 'outermost' },
    { id: 'empty', kind: 'pre-step-filter', blockKinds: [] },
    textAction('b', 'B', { mergeMode: 'merged', dedupe: 'batch' }),
  ] }], { promptConfigOptions: { loadTemplate: file => file && { text: 'A', source: { actionId: 'other' } } } })
  let hit = false; let reads = 0
  rules[0].when = () => { reads++; return hit }
  const h = harness()
  const dispose = mountRuleSources(h.ctx, [{ moduleId: 'module', rules }])
  const agent = actor()
  const run = messages => h.run('agent/pre-step', [{ agent, messages }], () => ({ kind: 'enter', messages, startsRequestSeries: true }))
  const original = [{ id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER' }] }]
  assert.equal((await run(original)).messages.length, 1)
  hit = true
  const included = await run(original)
  assert.equal(included.messages.length, 2, JSON.stringify({ warnings: h.warnings, reads, events: [...h.events.keys()] }))
  assert.deepEqual(included.messages[1].content.map(item => item.text), ['A', 'B'])
  assert.deepEqual(included.messages[1].source, { kind: 'prompt-tool', moduleId: 'module', ruleId: 'notices', form: 'notice', summary: 'module / 合并提示' })
  assert.equal(included.startsRequestSeries, true)
  assert.equal(reads, 2)
  assert.equal((await run(included.messages)).messages.length, 2)
  dispose()
})

test('协调器迟到时首步仍投递一次，步内替换从下一步生效', async t => {
  const { ctx, agent, runtime } = await startRuleAgent(t)
  const publish = text => runtime.replace([{ moduleId: 'example', rules: compileRules([
    { id: 'hi', then: [textAction('hello', text, { position: 'after-all', dedupe: 'batch' })] },
  ]) }])
  const run = async change => {
    const result = await ctx.waterfall(scopeTarget(agent, agent), 'agent/pre-step', { agent, messages: [] }, () => {
      change?.()
      return { kind: 'enter', messages: [] }
    })
    return result.messages.flatMap(message => message.content.map(block => block.text))
  }
  publish('first')
  assert.deepEqual(await run(), ['first'])
  installPreStepCoordinator(ctx)
  assert.deepEqual(await run(() => publish('second')), ['first'])
  assert.deepEqual(await run(), ['second'])
  runtime.replace([])
  assert.deepEqual(await run(), [])
})

test('协调器接收最外层指令策略和自定义 ID，独立动作释放后停止判定', async t => {
  const { ctx, agent } = await startRuleAgent(t)
  const coordinator = installPreStepCoordinator(ctx)
  const policy = { kind: 'instruction-policy', id: 'hide', fileIds: ['README.md'] }
  const merged = { position: 'after-all', mergeMode: 'merged', dedupe: 'batch' }
  const rules = compileRules([{ id: 'local', then: [
    textAction('agents-file-example', 'CUSTOM', merged),
    { ...policy, id: 'default', fileIds: ['DEFAULT.md'] },
    { ...policy, waterfallPosition: 'outermost', maxPerTurn: 1 },
    textAction('tail', 'TAIL', merged),
  ] }])
  const warnings = []
  t.after(mountRuleSources(agent.ctx, [{ moduleId: 'policy', rules }], { agent, warnOnce: message => warnings.push(message) }))
  let checks = 0
  const off = registerAction(agent.ctx, policy, { when: () => { checks++; return true } })
  const run = () => ctx.waterfall(scopeTarget(agent, agent), 'agent/pre-step', { agent, messages: [] }, () => ({ kind: 'enter', messages: [] }))
  const first = await run()
  off()
  await run()
  assert.equal(checks, 1)
  assert.deepEqual(coordinator.instructionPolicyOf(agent, []), { 'README.md': ['policy/local'], 'DEFAULT.md': ['policy/local'] })
  assert.deepEqual(first.messages.map(message => message.content.map(block => block.text)), [['CUSTOM', 'TAIL']])
  assert.ok(warnings.some(message => message.includes('maxPerTurn')))
})

test('指令策略按本步已封存的工具选择分支，无法核实时保留原导语，跨模块按序拼接', async t => {
  const { ctx, agent, runtime } = await startRuleAgent(t)
  const coordinator = installPreStepCoordinator(ctx)
  ctx.tools.register({
    name: 'sample', description: 'sample', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'number' }, render: () => [] }, execute: async () => 1,
  })
  const instructions = intro => [{
    role: 'user', source: { kind: 'agent-instructions', changes: [{ action: 'set', path: 'AGENTS.md' }] },
    content: [{ type: 'text', text: `<system-reminder>\n${intro}\n\nInstructions from: AGENTS.md\n\nBODY\n</system-reminder>` }],
  }]
  const messages = instructions('ORIGINAL')
  const run = async deny => {
    const modelSelection = { model: 'selected-flash', provider: 'local' }
    runtime.replace([{ moduleId: 'policy', rules: compileRules([
      { id: 'surface', then: [{ id: 'scope', kind: 'tool-visibility', deny: deny ?? [] }] },
      { id: 'message', if: { tool: { name: 'sample' } },
        then: [{ id: 'allow', kind: 'instruction-policy', intro: 'VISIBLE' }],
        else: [{ id: 'deny', kind: 'instruction-policy', intro: 'HIDDEN' }] },
    ]) }])
    if (deny) await agent.ctx.systemPrompt.assemble({ agent, scope: agent, modelSelection, toolStep: ToolStep.capture(agent.ctx.tools, agent) })
    const result = await ctx.waterfall(scopeTarget(agent, agent), 'agent/pre-step', { agent, messages, modelSelection }, () => ({ kind: 'enter', messages }))
    return result.messages[0].content[0].text.split('\n')[1]
  }
  assert.deepEqual([await run([]), await run(['sample']), await run()], ['VISIBLE', 'HIDDEN', 'ORIGINAL'])

  const policy = (moduleId, channelOrder, intro) => ({ moduleId, rules: compileRules([
    { id: 'message', then: [
      { id: 'intro', kind: 'instruction-policy', channelOrder, intro, fileIds: ['README.md'] },
      { id: 'same', kind: 'instruction-policy', channelOrder, fileIds: ['README.md'] },
    ] },
  ]) })
  const last = policy('a', 20, 'LAST')
  runtime.replace([last, policy('b', 10, 'FIRST\n\nMORE')])
  assert.deepEqual(coordinator.instructionPolicyOf(agent, []), { 'README.md': ['b/message', 'a/message'] })
  const result = await ctx.waterfall(scopeTarget(agent, agent), 'agent/pre-step', { agent, messages }, () => ({ kind: 'enter', messages }))
  const expected = instructions('FIRST\n\nMORE\nLAST')
  assert.deepEqual(result.messages, expected)
  assert.deepEqual(coordinator.filterInstructions(agent, result.messages), expected)
  runtime.replace([last])
  assert.deepEqual(coordinator.filterInstructions(agent, messages), instructions('LAST'))

  const introPolicy = fields => ({ moduleId: 'intro', rules: compileRules([
    { id: 'message', then: [{ id: 'intro', kind: 'instruction-policy', channelOrder: 15, ...fields }] },
  ]) })
  const clear = introPolicy({ intro: '' })
  runtime.replace([clear])
  const body = 'Instructions from: AGENTS.md\n\nBODY\n</system-reminder>'
  const budget = 'Workspace instruction budget 512 bytes: truncated AGENTS.md from 1000 to 4 bytes'
  for (const prefix of ['', budget + '\n\n']) {
    const input = instructions(prefix + 'ORIGINAL')
    const cleared = coordinator.filterInstructions(agent, input)
    assert.equal(cleared[0].content[0].text, '<system-reminder>\n' + prefix + body)
    assert.deepEqual(coordinator.filterInstructions(agent, cleared), cleared)
  }
  runtime.replace([last, clear, policy('b', 10, 'FIRST')])
  assert.deepEqual(coordinator.filterInstructions(agent, messages), instructions('FIRST\nLAST'))
  runtime.replace([introPolicy({})])
  assert.deepEqual(coordinator.filterInstructions(agent, messages), messages)
})

test('装配动作每轮共享一次工具描述与章节修改额度，旧工具限制持续生效', async t => {
  const { ctx, agent } = await startRuleAgent(t)
  for (const name of ['available', 'hidden']) ctx.tools.register({
    name, description: 'original', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'number' }, render: () => [] }, execute: async () => 1,
  })
  const section = id => ({ id, kind: 'assembly', maxPerTurn: 1, target: { sections: { add: [{ name: id, text: id }] } } })
  t.after(registerAction(agent.ctx, section('STANDALONE')))
  const rules = compileRules([{ id: 'limited', then: [
    section('PLAIN'),
    { id: 'edit', kind: 'assembly', maxPerTurn: 1, target: {
      toolDescriptions: [{ name: 'available', match: 'original', text: 'edited' }],
      sections: { add: [{ name: 'note', text: 'NOTE' }] },
    } },
    { id: 'hide', kind: 'tool-visibility', maxPerTurn: 1, deny: ['hidden'] },
  ] }])
  const warnings = []
  t.after(mountRuleSources(agent.ctx, [{ moduleId: 'limits', rules }], { agent, warnOnce: message => warnings.push(message) }))
  const assemble = async () => {
    const result = await agent.ctx.systemPrompt.assemble({ agent, scope: agent, toolStep: ToolStep.capture(agent.ctx.tools, agent) })
    assert.ok(!result.tools.some(tool => tool.name === 'hidden'))
    return [result.tools.find(tool => tool.name === 'available')?.description,
      ...['NOTE', 'PLAIN', 'STANDALONE'].filter(text => result.sections.some(section => section.text === text))]
  }
  agent.session.append('turn/start', { turn: 1 })
  assert.deepEqual(await assemble(), ['edited', 'NOTE', 'PLAIN', 'STANDALONE'])
  assert.deepEqual(await assemble(), ['original'])
  agent.session.append('turn/start', { turn: 2 })
  assert.deepEqual(await assemble(), ['edited', 'NOTE', 'PLAIN', 'STANDALONE'])
  assert.ok(warnings.some(message => message.includes('maxPerTurn')))
})

test('统一规则：编译拒绝多启用互斥组、重复身份与动态 registration 效果', () => {
  const a = { id: 'a', group: 'mode', exclusive: true, then: [textAction('one', 'A')] }
  const b = { id: 'b', group: 'mode', then: [textAction('two', 'B')] }
  assert.throws(() => compileRules([a, b]), /exclusive|互斥/)
  assert.doesNotThrow(() => compileRules([{ ...a, groupScope: 'cross-module' }, { ...b, groupScope: 'cross-module' }]))
  assert.throws(() => compileRules([{ ...a, groupScope: 'invalid' }]), /groupScope/)
  assert.equal(compileRules([a, { ...b, enabled: false }]).length, 2)
  assert.throws(() => compileRules([a, a]), /duplicate/)
  for (const id of ['.', '..', '../outside', 'bad:name', 'bad?name', 'bad' + String.fromCharCode(1)]) {
    for (const enabled of [true, false]) assert.throws(() => compileRules([{ id, enabled, then: [{ id: 'action/path:encoded', kind: 'request-params', patch: {} }] }]), /rule id/)
  }
  assert.doesNotThrow(() => compileRules([{ id: '合法.rule-id', then: [{ id: 'action/path:encoded', kind: 'request-params', patch: {} }] }]))
  assert.throws(() => compileRules([{ id: 'duplicate-actions', then: [textAction('x', 'A'), textAction('x', 'B')] }]), /duplicate/)
  assert.throws(() => compileRules([{ id: 'fake', then: [textAction('x', 'A', { form: 'snapshot' })] }]), /snapshot/)
  assert.throws(() => compileRules([{ id: 'invalid-budget', then: [{ ...textAction('x', 'A'), maxPerTurn: 1 }] }]), /maxPerTurn/)
  assert.throws(() => compileRules([{ id: 'conflicting-order', then: [
    { id: 'first', kind: 'request-params', patch: { maxTokens: 10 }, channelOrder: 20 },
    { id: 'second', kind: 'request-params', patch: { maxTokens: 20 }, channelOrder: 10 },
  ] }]), /channelOrder.*first.*second/)
  for (const action of [
    { id: 'complete', kind: 'inject-text', config: { id: 'complete', layer: 'system-section', text: 'ALL', params: { complete: true } } },
    { id: 'suppress', kind: 'inject-text', config: { id: 'suppress', layer: 'system-section', text: 'ALL', params: { suppressRuntimeContext: true } } },
  ]) assert.throws(() => compileRules([{ id: 'fixed', if: { phase: { promoted: false } }, then: [action] }]), /registration|when/)
  const planned = compileRules([{ id: 'edit', then: [
    { id: 'edit', kind: 'assembly', target: { toolDescriptions: [{ name: 'read', match: 'old', text: 'description' }] } },
  ] }])[0]
  assert.ok(planned.actions[0].execution.stages.includes('tool-description'))
  const meta = getRuleEditorMeta()
  for (const kind of ['tool-visibility', 'instruction-policy']) assert.ok(!meta.actions.find(action => action.kind === kind).fields.includes('maxPerTurn'))
  const { capability, value } = meta.hostControls.find(item => item.scope === 'process' && item.default)
  assert.deepEqual({ capability, value }, { capability: 'ptc-disable-node-api', value: true })
  const processRule = { id: 'process', executionScope: 'process', then: [{ id: 'control', kind: 'host-control', capability, value }] }
  assert.doesNotThrow(() => compileRules([processRule]))
  assert.throws(() => compileRules([{ ...processRule, executionScope: 'agent' }]), /executionScope/)
  assert.throws(() => compileRules([{ ...processRule, if: { scope: { audience: 'main' } } }]), /conditions/)
  assert.equal(meta.actions.find(action => action.kind === 'inject-text').supportsWhen, true)
  const example = meta.actions.find(action => action.kind === 'inject-text').example
  const derived = compileRules([{ id: 'two-texts', then: [{ ...example, id: 'first' }, { ...example, id: 'second' }] }])[0]
  assert.deepEqual(derived.actions.map(action => action.compiledConfig.id), ['rule:two-texts:first', 'rule:two-texts:second'])
  for (const { example } of meta.predicates) assert.doesNotThrow(() => compileWhen(example))
  assert.throws(() => compileWhen({ scope: { audence: 'main' } }), TypeError)
  assert.throws(() => compileRulePlan([{ id: 'typo', if: { not: { scope: { audence: 'main' } } }, then: [textAction('body', 'local')] }]), TypeError)
  for (const { kind, example, channel, phase, lifecycle, stages } of meta.actions) {
    const [rule] = compileRules([{ id: kind, then: [{ ...example, id: 'action' }] }])
    assert.deepEqual(rule.actions[0].execution, { channel, phase, lifecycle, stages })
  }
})

test('共享规则计划独立绑定同名会话，增量编译仍检查跨规则投递冲突', async t => {
  const root = new Context()
  await root.use(MemorySessionDataService)
  await root.use(SessionProjections)
  t.after(() => root.fiber.dispose())
  const source = { id: 'greet', if: { count: { of: 'turn', min: 1 } }, then: [textAction('notice', 'hello')] }
  const plan = compileRulePlan([source])
  assert.deepEqual(structuredClone(plan)[0].definition, source)
  assert.ok(Object.isFrozen(plan[0].definition.then))
  assert.doesNotThrow(() => structuredClone(compileRulePlan([{ ...source, id: 'constructor' }], { ruleRevisions: {}, configOrder: {} })))
  const [first] = instantiateCompiledRules(plan)
  const expanded = compileRulePlan([source, { id: 'sibling', then: [textAction('extra', 'extra')] }], {}, plan)
  assert.equal(instantiateCompiledRules(expanded, undefined, [first])[0], first)
  const changed = compileRulePlan([source], { configOrder: { greet: 100 } }, expanded)
  assert.equal(changed[0].actions[0].channelOrder, 100)
  const [second] = instantiateCompiledRules(structuredClone(plan))
  const active = await createUnpublishedSession(root, { id: 'reused' })
  active.append('turn/start', { turn: 1 })
  const empty = await createUnpublishedSession(root, { id: 'reused' })
  assert.equal(ruleMatches(first, ruleFrame('agent/request', [{ agent: { session: active } }])), true)
  assert.equal(ruleMatches(second, ruleFrame('agent/request', [{ agent: { session: empty } }])), false)
  assert.throws(() => compileRulePlan([source, { ...source, id: 'duplicate' }], {}, plan), TypeError)
  const [branch] = compileRules([{ id: 'branch', then: [
    { if: { session: { type: 'turn/start', present: true } }, then: [textAction('yes', 'Y')], else: [textAction('no', 'N')] },
  ] }])
  const frame = () => ruleFrame('agent/pre-step', [{ agent: { session: empty } }])
  const initial = frame()
  const [yes, no] = branch.actions.map(action => ({ rule: branch, ...action }))
  assert.equal(actionMatches(yes, initial), false)
  empty.append('turn/start', { turn: 1 })
  assert.equal(actionMatches(no, initial), true, '同一帧的另一分支沿用已判定的条件')
  assert.equal(actionMatches(yes, frame()), true, '新帧重新读取会话')
})

test('按轮计数同时读取轮次边界和可见消息，增量、重建与替换结果一致', async t => {
  const { agent, ctx } = await startRuleAgent(t)
  const { session } = agent
  const counts = ['user-message', 'assistant-message', 'tool-call'].map(of => ({ count: { of, per: 'turn', min: 1 } }))
  const predicates = counts.map(spec => compileWhen(spec))
  ctx.on('session/event', (source, event) => {
    for (const predicate of predicates) predicate.observe(source, event)
  })
  const check = expected => {
    assert.deepEqual(predicates.map(predicate => predicate(session)), expected)
    assert.deepEqual(counts.map(spec => compileWhen(spec)(session)), expected)
  }
  session.append('turn/start', { turn: 1 })
  const user = session.append('user/message', { role: 'user', content: [] }, { surfaceOp: 'append' })
  const reply = session.append('assistant/message', { turn: 1, message: { role: 'assistant', content: [] } }, { surfaceOp: 'append' })
  session.append('tool/call', { turn: 1, name: 'read' })
  check([true, true, true])
  session.append('turn/start', { turn: 2 })
  check([false, false, false])
  const input = session.append('user/message', { role: 'user', content: [] }, { surfaceOp: 'append' })
  check([true, false, false])
  session.append('developer/message', { message: { role: 'developer', content: [] } }, {
    surfaceOp: { op: 'replace', startSeq: user.seq, endSeq: input.seq }, sourceEventSeqs: [user.seq, reply.seq, input.seq],
  })
  check([false, false, false])
})

test('世界书读取模型回答，续跑忽略推理，锚点跟随可见消息顺序', async t => {
  const { agent, ctx, runtime } = await startRuleAgent(t)
  const { session } = agent
  const user = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  const first = session.append('user/message', user('first'), { surfaceOp: 'append' })
  session.append('user/message', user('newer'), { surfaceOp: 'append' })
  session.append('user/message', { ...user('seed'), source: { kind: 'prompt-tool', moduleId: 'book',
    ruleId: 'story', actionId: 'seed', form: 'notice', summary: '起点' } }, { surfaceOp: 'append' })
  session.append('assistant/message', { message: createAssistantMessage({ source: { provider: 'local', model: 'test' },
    content: [{ type: 'reasoning', text: 'continue' }, { type: 'text', text: 'answer' }] }) }, { surfaceOp: 'append' })
  session.append('user/message', user('earlier'), {
    surfaceOp: { op: 'replace', startSeq: first.seq, endSeq: first.seq }, sourceEventSeqs: [first.seq],
  })
  const recent = input => interpolateVariables('{{lastusermessage}}|{{lastcharmessage}}', {}, input)
  assert.equal(recent(session), 'newer|answer')
  const legacy = { snapshotEvents: () => [{ type: 'user/message', data: { message: { content: [{ text: 'legacy' }] } } }] }
  assert.equal(recent(legacy), 'legacy|')
  assert.equal(recent({ ...legacy, deriveEventMessage: () => null }), '|')
  assert.equal(recent({ ...legacy, surface: { nodes: [] } }), '|')
  runtime.replace([{ moduleId: 'book', rules: compileRules([
    { id: 'story', then: [textAction('seed', 'seed', { dedupe: 'session', position: 'after-all' }),
      { if: { anchor: { subject: 'userMessage', keys: ['earlier'], after: { action: 'seed' } } }, then: [textAction('late', 'late', { position: 'after-all' })] },
      textAction('history', 'matched', { position: 'after-all', strategy: 'context-activation', params: { keys: ['answer'], activation: { scan: 'history', scanDepth: 1 } } }),
    ] },
  ]) }])
  const run = async () => (await ctx.waterfall(scopeTarget(agent, agent), 'agent/pre-step', { agent, messages: [] },
    () => ({ kind: 'enter', messages: [] }))).messages.map(row => row.content[0].text)
  assert.deepEqual(await run(), ['matched'])
  session.append('user/message', user('earlier'), { surfaceOp: 'append' })
  assert.deepEqual(await run(), ['late'])
  const stop = ruleFrame('agent/turn-stopping', [{ agent, turn: 1 }])
  const matches = key => compileWhen({ text: { subject: 'assistantText', keys: [key] } })(stop.subject)
  assert.equal(matches('continue'), false)
  assert.equal(matches('answer'), true)

  runtime.replace([{ moduleId: 'book', rules: compileRules([{ id: 'empty', then: [
    textAction('seed', ''), textAction('sibling', 'real', { position: 'after-all' }),
    { if: { anchor: { subject: 'userMessage', keys: ['go'], after: { action: 'seed' } } },
      then: [{ id: 'filter', kind: 'pre-step-filter', blockKinds: ['prompt-tool'] }] },
  ] }]) }])
  const { messages } = await ctx.waterfall(scopeTarget(agent, agent), 'agent/pre-step', { agent, messages: [] },
    () => ({ kind: 'enter', messages: [] }))
  session.append('user/message', messages[0], { surfaceOp: 'append' })
  session.append('user/message', user('go'), { surfaceOp: 'append' })
  assert.deepEqual(await run(), ['real'], '空锚点不能借同级投递激活过滤器')
})

test('世界书按配置深度和延迟激活，组内抽选独立于准入概率且同代稳定', t => {
  const messages = Array.from({ length: 1001 }, (_, index) => ({
    role: 'user', content: [{ type: 'text', text: index ? 'recent' : 'first' }],
  }))
  const entry = (id, key, activation) => textAction(id, id, {
    strategy: 'context-activation', params: { keys: [key], activation: { scan: 'history', ...activation } },
  })
  const session = {}
  const select = (...then) => {
    const configs = compileRules([{ id: 'book', then }])[0].actions.map(action => action.compiledConfig)
    return () => [...selectContextActivation(configs, session, messages)].flatMap(config => config.texts)
  }
  assert.deepEqual(select(entry('deep', 'first', { scanDepth: 1001 }), entry('later', 'recent', { delay: 1002 }))(), ['deep'])
  const group = select(entry('a', 'recent', { selectionGroup: 'g', probability: 50 }), entry('b', 'recent', { selectionGroup: 'g' }))
  const random = t.mock.method(Math, 'random', () => 0.75)
  random.mock.mockImplementationOnce(() => 0.25)
  assert.deepEqual(group(), ['b'])
  random.mock.mockImplementation(() => 0.25)
  assert.deepEqual(group(), ['b'])
  messages.push(messages.at(-1))
  assert.deepEqual(group(), ['a'])
})

test('同名技能按 Agent 和当前可见内容去重，清空队列或压缩后可重试', async t => {
  const { ctx, agent } = await startRuleAgent(t)
  await ctx.use((await import('@deepseek-ai/dsh-skill')).default)
  await ctx.use(await import('../../src/engine/skill-search.ts'))
  ctx.skills.register({ name: 'sample', source: 'runtime', description: 'Example', content: 'Body' })
  const load = (target = agent) => ctx.tools.get('skill_load', target).execute({ name: 'sample' }, { agent: target })
  await Promise.all([load(), load()])
  await load()
  assert.deepEqual(agent.inbox.nextStep.map(message => message.source.name), ['sample'])
  const other = await ctx.agents.create({ sessionId: 'other', agentOptions: agent.options })
  await load(other.agent)
  assert.equal(other.agent.inbox.nextStep.length, 1)
  agent.inbox.clear()
  await load()
  assert.equal(agent.inbox.nextStep.length, 1)
  const { seq } = agent.session.append('user/message', agent.inbox.nextStep[0], { surfaceOp: 'append' })
  agent.inbox.clear()
  await load()
  assert.equal(agent.inbox.nextStep.length, 0)
  agent.session.append('user/message', { role: 'user', content: [] }, {
    surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq],
  })
  await load()
  assert.equal(agent.inbox.nextStep.length, 1)
})

test('运行事件：请求结束沿用重试裁决，通知按真实轮次限次并随规则撤回', async t => {
  const { ctx, agent, runtime, reports, run } = await startRuleAgent(t)
  for (const [oldKind, kind] of [
    ['request-finish', 'request-finish-inject'],
    ['tool-settled', 'tool-settled-inject'],
    ['ptc-state-lost', 'ptc-state-lost-inject'],
    ['ptc-dispatch-log', 'ptc-dispatch-log-replace'],
  ]) {
    const action = kind === 'ptc-dispatch-log-replace' ? 'replace-log' : 'inject'
    for (const name of [oldKind, kind]) {
      const item = { id: 'event', kind: name, action, text: 'notice' }
      const error = name === oldKind ? /unknown action/ : /action/
      assert.throws(() => compileRules([{ id: 'old', then: [item] }]), error)
      assert.throws(() => registerAction(agent.ctx, item), error)
    }
    if (action === 'inject') assert.throws(() => compileRules([{ id: 'pending', if: { memory: { pending: true } },
      then: [{ id: 'notice', kind, text: 'notice' }] }]), /memory reminder/)
  }
  const reply = { id: 'reply', then: [{ id: 'reply', kind: 'stream-output', mode: 'replace', text: 'local' }] }
  const finish = { id: 'finish', if: { all: [{ names: { allow: ['stop'] } }, { scope: { modelScope: 'flash' } }] },
    then: [{ id: 'finish', kind: 'request-finish-inject', text: 'notice' }] }
  const publish = rules => runtime.replace([{ moduleId: 'events', rules: compileRules(rules) }])
  publish([{ id: 'gates', then: [
    { id: 'confirm', kind: 'tool-gate', decision: 'ask' },
    { id: 'blocked', kind: 'tool-gate', decision: 'deny', reason: 'blocked' },
  ] }])
  const decision = await ctx.waterfall(scopeTarget(agent, agent), 'tools/pre-execute', { agent, name: 'read' }, async () => ({ kind: 'allow' }))
  assert.deepEqual(decision, { kind: 'deny', reason: 'blocked' })
  publish([reply])
  assert.deepEqual(await run(), ['local'])
  publish([reply, finish])
  const retry = { kind: 'retry' }
  const payload = { agent, config: { model: 'attempt-flash' }, reason: { kind: 'stop' }, signal: new AbortController().signal }
  assert.equal(await ctx.waterfall(scopeTarget(agent, agent), 'agent/request-finish', payload, async () => retry), retry)
  assert.equal(agent.inbox.nextStep.length, 0)
  assert.equal((await run()).length, 3)
  assert.ok(reports.some(item => item.channel === 'agent/request-finish' && item.outcome === 'hit'))
  assert.equal((await run()).length, 5)
  publish([reply])
  assert.equal((await run()).length, 6)
})

for (const standalone of [false, true]) {
  test(`运行事件：流式中途首次${standalone ? '独立注册' : '发布'}请求结束通知，按当前轮次限次`, async t => {
    const { agent, runtime, run } = await startRuleAgent(t)
    const reply = { id: 'reply', then: [{ id: 'reply', kind: 'stream-output', mode: 'replace', text: 'local' }] }
    const finish = { id: 'finish', kind: 'request-finish-inject', text: 'notice' }
    const publish = rules => runtime.replace([{ moduleId: 'events', rules: compileRules(rules) }])
    let revoke = () => publish([reply])
    publish([reply])
    agent.ctx.once('agent/assistant-stream', () => {
      if (standalone) revoke = registerAction(agent.ctx, { ...finish, maxPerTurn: 2 })
      else publish([reply, { id: 'notice', then: [finish] }])
    })
    const steps = standalone ? 3 : 2
    assert.equal((await run()).length, steps)
    assert.equal((await run()).length, steps * 2)
    revoke()
    assert.equal((await run()).length, steps * 2 + 1)
  })
}

test('运行事件：最终结果只读，PTC 只替换未被下游改写的日志，状态丢失核对所属对象', async t => {
  const { ctx, agent, runtime, reports } = await startRuleAgent(t)
  const when = { all: [
    { names: { allow: ['probe'] } }, { text: { subject: 'toolResult', keys: ['settled'] } }, { scope: { modelScope: 'pro' } },
  ] }
  ctx.tools.register({
    name: 'probe', description: 'probe', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'number' }, render: () => [{ type: 'text', text: 'settled' }] }, execute: () => 1,
  })
  runtime.replace([{ moduleId: 'events', rules: compileRules([
    { id: 'result', if: when, then: [{ id: 'result', kind: 'tool-settled-inject', text: 'notice' }] },
    { id: 'log', if: when, then: [{ id: 'log', kind: 'ptc-dispatch-log-replace', text: 'copy' }] },
    { id: 'loss', then: [{ id: 'loss', kind: 'ptc-state-lost-inject', text: 'notice' }] },
  ]) }])
  const toolStep = ToolStep.capture(agent.ctx.tools, agent)
  await agent.ctx.systemPrompt.assemble({ agent, scope: agent, toolStep, modelSelection: { provider: 'local', model: 'pro' } })
  const batch = await ctx.tools.execute({ agent, toolStep, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: 'probe', name: 'probe', arguments: '{}' }],
  })
  const { content, value } = batch.results[0].result
  assert.equal(value, 1)
  assert.equal(agent.inbox.nextStep.length, 1)
  const log = (name, next = content) => ctx.waterfall(scopeTarget(ctx.tools, agent), 'tools/ptc-dispatch-log',
    { agent, exec: { agent, toolStep }, name, content }, async () => next)
  assert.deepEqual(await log('probe'), [{ type: 'text', text: 'copy' }])
  assert.equal(content[0].text, 'settled')
  assert.equal(await log('other'), content)
  const prior = []
  assert.equal(await log('probe', prior), prior)
  let checked = 0
  const off = registerAction(agent.ctx, { kind: 'ptc-state-lost-inject', id: 'direct', text: 'notice' }, { when: () => { checked++; return true } })
  const lost = owner => ctx.emit('ptc-runtime/state-lost', { owner })
  lost({ id: agent.id })
  assert.equal(checked, 0)
  assert.ok(!reports.some(item => item.ruleId === 'loss'))
  lost(agent)
  assert.equal(checked, 1)
  assert.equal(agent.inbox.nextStep.length, 3)
  const held = Promise.withResolvers()
  const pending = log('probe', held.promise)
  const unregister = registerAction(agent.ctx, { kind: 'ptc-dispatch-log-replace', id: 'standalone', text: 'direct' })
  const direct = log('other', held.promise)
  unregister()
  off()
  runtime.replace([])
  held.resolve(content)
  assert.equal(await pending, content)
  assert.equal(await direct, content)
  reports.length = 0
  lost(agent)
  assert.equal(checked, 1)
  assert.equal(await log('probe'), content)
  assert.equal(reports.length, 0)
})

test('独立挂载只读计划及其结构化副本时按实际模型选择分支', async t => {
  const { agent, run } = await startRuleAgent(t)
  const reply = text => ({ id: text, kind: 'stream-output', mode: 'replace', text })
  const plan = compileRulePlan([{ id: 'choose', if: { scope: { modelScope: 'pro' } },
    then: [reply('pro')], else: [reply('other')] }])
  for (const rules of [plan, structuredClone(plan)]) {
    const off = mountRuleSources(agent.ctx, [{ moduleId: 'choose', rules }], { agent })
    assert.equal((await run()).at(-1), 'other')
    off()
  }
})

const conflictingPersona = { id: 'conflict', then: [true, false].map(complete =>
  ({ id: String(complete), kind: 'persona', complete })) }

test('跨运行时更新及恢复保留重试正文顺位，撤回时才切换候选', async t => {
  const { agent, runtime, reports, run } = await startRuleAgent(t)
  const policy = text => ({ id: 'retry', then: [{ id: 'retry', kind: 'request-retry', text }] })
  const publish = () => runtime.replace([{ moduleId: 'first', rules: compileRules([policy('first')]) }])
  publish()
  const off = mountRuleSources(agent.ctx, [{ moduleId: 'second', rules: compileRules([policy('second'),
    { id: 'fallback', then: [{ id: 'reply', kind: 'stream-output', mode: 'replace', text: 'local' }] },
  ]) }], { agent, onOutcome: report => reports.push(report) })
  t.after(off)
  const winner = async () => {
    await run()
    return reports.filter(item => item.ruleId === 'retry' && item.outcome === 'hit').map(item => item.moduleId)
  }
  assert.deepEqual(await winner(), ['first'])
  assert.throws(() => runtime.replace([{ moduleId: 'first', rules: compileRules([conflictingPersona]) }]), TypeError)
  assert.deepEqual(await winner(), ['first'])
  publish()
  assert.deepEqual(await winner(), ['first'])
  runtime.replace([])
  assert.deepEqual(await winner(), ['second'])
})

test('候选预检失败后同轮的 turn-stop 不重复投递', async t => {
  const { agent, runtime, run } = await startRuleAgent(t)
  runtime.replace([{ moduleId: 'resume', rules: compileRules([
    { id: 'reply', then: [{ id: 'reply', kind: 'stream-output', mode: 'replace', text: 'local' }] },
    { id: 'resume', then: [textAction('resume', 'continue', { layer: 'turn-stop', dedupe: 'none' })] },
  ]) }])
  const off = agent.ctx.on('agent/turn-stopping', () => {
    off()
    assert.throws(() => runtime.replace([{ moduleId: 'resume', rules: compileRules([conflictingPersona]) }]), TypeError)
  })
  assert.deepEqual(await run(), ['local', 'local'])
})

test('统一规则：真实 SystemPrompt 的条件段共享判定，主子受众隔离且卸载移除注册', async () => {
  const root = new Context()
  await root.use(MemorySessionDataService)
  await root.use(SessionProjections)
  await root.use(SystemPrompt)
  const main = actor()
  const child = { ...actor(), session: { ...actor().session, id: 'child', header: { delegationDepth: 1 } } }
  createScope(root, main)
  createScope(root, child, { parent: main })
  const rules = compileRules([{ id: 'assembly-text', if: { scope: { audience: 'main' } }, then: [
    { id: 'section', kind: 'inject-text', config: { layer: 'system-section', text: 'SYSTEM', order: 10 } },
    { id: 'context', kind: 'inject-text', config: { layer: 'runtime-context', text: 'RUNTIME', order: 20 } },
  ] }])
  const predicate = rules[0].when
  let reads = 0
  rules[0].when = subject => { reads++; return predicate(subject) }
  const dispose = mountRuleSources(root, [{ moduleId: 'module', rules }])
  const context = { agent: main, scope: main }
  const owned = entries => entries.filter(entry => entry.name.startsWith('prompt-tool:'))
  const first = await root.systemPrompt.assemble(context)
  assert.deepEqual(owned(first.sections).map(entry => entry.text), ['SYSTEM'])
  assert.deepEqual(owned(first.contexts).map(entry => entry.text), ['RUNTIME'])
  assert.equal(reads, 1)
  const delegated = await root.systemPrompt.assemble({ agent: child, scope: child })
  assert.ok(owned([...delegated.sections, ...delegated.contexts]).every(entry => entry.text === ''))
  assert.equal(reads, 2)
  await root.systemPrompt.assemble(context)
  assert.equal(reads, 3, '复用同一 context 对象的下一次装配也必须重判')
  dispose()
  const released = await root.systemPrompt.assemble(context)
  assert.deepEqual(owned(released.sections), [])
  assert.deepEqual(owned(released.contexts), [])
  assert.equal(reads, 3)

  const dynamic = compileRules([{ id: 'dynamic', then: [
    textAction('vars', 'owner={{owner}}', { layer: 'runtime-context', strategy: 'placeholder', fill: 'env-facts' }),
  ] }], { variables: { owner: 'COMPILED' } })
  let effective = { owner: 'LIVE' }
  const release = mountRuleSources(root, [{ moduleId: 'module', rules: dynamic }], { variableStore: { read: () => ({ effective }) } })
  const render = async () => owned((await root.systemPrompt.assemble(context)).contexts).map(entry => entry.text)
  assert.deepEqual(await render(), ['owner=LIVE'])
  effective = {}
  assert.deepEqual(await render(), ['owner='], '删除变量后不能回退到编译时副本')
  release()
})

test('章节按画布跨档排序，同名贡献独立投递且规则按原名匹配', async t => {
  const root = new Context()
  await root.use(MemorySessionDataService)
  await root.use(SessionProjections)
  await root.use(SystemPrompt, { includeHarnessIdentity: false })
  t.after(() => root.fiber.dispose())
  const outside = [{ name: 'external', order: 10, text: 'EXTERNAL' },
    { name: 'same', order: 20, text: 'ORIGINAL' }, { name: 'remove-me', order: 30, text: 'OLD' }]
  for (const section of outside) root.systemPrompt.section(section)
  const inject = (id, order) => ({ id, kind: 'inject-text', config: { layer: 'system-section', order, text: id } })
  const assembly = (id, sections) => ({ id, kind: 'assembly', target: { sections } })
  const rules = (duplicates, order = { late: 0, early: 10, add: 20, edit: 30 }) => compileRules([
    { id: 'late', then: [inject('LATE', 30)] },
    { id: 'early', then: [inject('EARLY', 0)] },
    { id: 'add', then: [assembly('add', { remove: ['remove-me'], add: [...duplicates, { name: 'remove-me', text: 'NEW', id: 'replacement' }] })] },
    { id: 'edit', then: [assembly('edit', { replace: [{ name: 'same', text: 'REPLACED' }], add: [{ name: 'same', text: 'SECOND' }], append: [{ name: 'same', text: 'APPENDED' }] })] },
  ], { configOrder: order })
  const runtime = createRuleRuntime(root)
  t.after(() => runtime.dispose())
  const first = { name: 'same', text: 'FIRST' }, automatic = { name: 'same', text: 'AUTO' }
  runtime.replace([{ moduleId: 'sections', rules: rules([first, automatic]) }])
  const { sections } = await root.systemPrompt.assemble({})
  assert.deepEqual(sections.filter(section => section.text).map(section => section.text),
    ['LATE', 'EXTERNAL', 'REPLACED\nAPPENDED', 'EARLY', 'FIRST', 'AUTO', 'NEW', 'SECOND'])
  assert.equal(sections.find(section => section.text.includes('REPLACED')).name, 'same')
  assert.equal(new Set(sections.map(section => section.name)).size, sections.length)
  assert.deepEqual(outside.map(section => section.order), [10, 20, 30])
  const nameOf = (list, text) => list.find(section => section.text === text).name
  runtime.replace([{ moduleId: 'sections', rules: rules([automatic, { ...first, text: 'UPDATED' }], { early: 0, late: 10, add: 20, edit: 30 }) }])
  const updated = (await root.systemPrompt.assemble({})).sections
  assert.equal(nameOf(updated, 'AUTO'), nameOf(sections, 'AUTO'))
  assert.equal(nameOf(updated, 'UPDATED'), nameOf(sections, 'FIRST'))
  assert.equal(nameOf(updated, 'LATE'), nameOf(sections, 'LATE'), '画布移位保留投递身份')
  runtime.replace([{ moduleId: 'sections', rules: rules([automatic]) }])
  assert.equal(nameOf((await root.systemPrompt.assemble({})).sections, 'AUTO'), nameOf(sections, 'AUTO'))
  const taken = nameOf(sections, 'NEW')
  const release = root.systemPrompt.section({ name: taken, text: 'THIRD-PARTY', order: 0 })
  const collision = (await root.systemPrompt.assemble({})).sections
  assert.equal(nameOf(collision, 'THIRD-PARTY'), taken)
  assert.notEqual(nameOf(collision, 'NEW'), taken)
  release()
  assert.equal(nameOf((await root.systemPrompt.assemble({})).sections, 'NEW'), nameOf(collision, 'NEW'))
  assert.throws(() => rules([{ ...first, id: 'duplicate' }, { ...automatic, id: 'duplicate' }]), /duplicate assembly.sections.add id/)
})

test('独立装配动作按原名组合并在解除后撤回', async t => {
  const root = new Context()
  await root.use(MemorySessionDataService)
  await root.use(SessionProjections)
  await root.use(SystemPrompt, { includeHarnessIdentity: false })
  t.after(() => root.fiber.dispose())
  const session = await createUnpublishedSession(root, { id: 'standalone-sections' })
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  registerAction(root, { kind: 'assembly', id: 'append', target: { sections: { append: [{ name: 'brief', text: 'APPEND' }] } } })
  const off = registerAction(root, { kind: 'assembly', id: 'add', target: { sections: { add: [{ name: 'brief', text: 'BODY' }] } } })
  const assembly = await root.systemPrompt.assemble({ session })
  const section = assembly.sections.find(entry => entry.text.startsWith('BODY'))
  assert.equal(section.text, 'BODY\nAPPEND')
  for (const { message, intent } of assembly.systemUpdates(false)) session.append('system/message', { turn: 1, step: 1, message }, intent)
  off()
  const closed = await root.systemPrompt.assemble({ session })
  assert.ok(closed.systemUpdates(false).some(({ message }) => message.source.sections.some(entry => entry.name === section.name)))
  for (const [removed, actionId] of [['ONE', undefined], ['TWO', undefined], ['ONE', 'same-action'], ['TWO', 'same-action']]) {
    const target = await createUnpublishedSession(root, { id: (actionId ?? 'anonymous') + '-' + removed })
    target.append('turn/start', { turn: 1 })
    target.append('step/start', { turn: 1, step: 1 })
    const offs = new Map(['ONE', 'TWO'].map(text => [text, registerAction(root,
      { kind: 'assembly', id: actionId, target: { sections: { add: [{ name: 'same', text, id: 'local' }] } } })]))
    const assemble = () => root.systemPrompt.assemble({ session: target })
    const first = await assemble()
    const names = new Map(first.sections.filter(entry => offs.has(entry.text)).map(entry => [entry.text, entry.name]))
    assert.equal(new Set(names.values()).size, 2)
    for (const { message, intent } of first.systemUpdates(false)) target.append('system/message', { turn: 1, step: 1, message }, intent)
    for (let round = 0; round < 3; round++) assert.deepEqual((await assemble()).systemUpdates(false), [])
    offs.get(removed)()
    const survivor = removed === 'ONE' ? 'TWO' : 'ONE'
    const next = await assemble()
    assert.equal(next.sections.find(entry => entry.text === survivor).name, names.get(survivor))
    assert.ok(next.systemUpdates(false).some(({ message }) => message.source.sections.some(entry =>
      entry.name === names.get(removed) && message.content[entry.contentIndex].text === '')))
    offs.get(survivor)()
  }
  const anonymous = entries => registerAction(root, { kind: 'assembly', target: { sections: { add: entries } } })
  const entry = (id, text) => ({ id, name: 'anonymous-brief', text })
  const releaseFirst = anonymous([entry('left', 'old left'), entry('right', 'old right')])
  const prior = (await root.systemPrompt.assemble({ session })).sections
  releaseFirst()
  const releaseSecond = anonymous([entry('right', 'new right'), entry('left', 'new left')])
  const updated = (await root.systemPrompt.assemble({ session })).sections
  for (const id of ['left', 'right']) {
    assert.equal(updated.find(s => s.text === 'new ' + id).name, prior.find(s => s.text === 'old ' + id).name)
  }
  releaseSecond()
  for (const standaloneAdds of [true, false]) {
    const compiled = createRuleRuntime(root)
    const add = { id: 'mix-add', kind: 'assembly', target: { sections: { add: [{ name: 'mixed', text: 'MIXED' }] } } }
    const append = { id: 'mix-tail', kind: 'assembly', target: { sections: { append: [{ name: 'mixed', text: 'TAIL' }] } } }
    compiled.replace([{ moduleId: 'mixed', rules: compileRules([{ id: 'mixed', then: [standaloneAdds ? { ...append, waterfallPosition: 'outermost' } : add] }]) }])
    const release = registerAction(root, standaloneAdds ? add : append, { prepend: !standaloneAdds })
    try { assert.ok((await root.systemPrompt.assemble({})).sections.some(entry => entry.text === 'MIXED\nTAIL')) }
    finally { release(); compiled.dispose() }
  }
})

test('冷恢复以原声明识别经宿主插值的同名章节', async t => {
  const previousHome = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'pt-section-'))
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  })
  const runtime = async (memory = false) => {
    const root = new Context()
    if (memory) await root.use(MemorySessionDataService)
    else {
      await root.use(SessionStore)
      await root.use(SessionPersistence, { root: join(home, 'sessions'), compression: 'none' })
      await root.use(SessionDataPersisted)
    }
    await root.use(SessionProjections)
    await root.use(SystemPrompt, { includeHarnessIdentity: false })
    const rules = createRuleRuntime(root)
    t.after(async () => { rules.dispose(); await root.fiber.dispose() })
    return { root, rules }
  }
  const source = texts => [{ moduleId: 'authored', rules: compileRules([{ id: 'added', then: [
    { kind: 'assembly', id: 'add', target: { sections: { add: texts.map(text => ({ name: 'brief', text })) } } },
    { kind: 'assembly', id: 'append', target: { sections: { append: [{ name: 'brief', text: 'APPEND' }] } } },
  ] }]) }]
  const first = await runtime()
  const session = await createLiveSession(first.root, { id: 'cold-sections' })
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  first.root.systemPrompt.variable('model', () => 'FIRST')
  first.rules.replace(source(['A {{model}}', 'B {{model}}']))
  const admitted = await first.root.systemPrompt.assemble({ session })
  const original = admitted.sections.find(entry => entry.text.startsWith('B ')).name
  const directory = join(home, '.prompt-tool', 'section-admissions')
  const updates = admitted.systemUpdates(false)
  assert.equal(existsSync(directory), false, '未提交的装配不写身份映射')
  for (const { message, intent } of updates) session.append('system/message', { turn: 1, step: 1, message }, intent)
  assert.equal(readdirSync(directory).length, 1)
  assert.deepEqual((await first.root.systemPrompt.assemble({ session })).systemUpdates(false), [])
  assert.equal(readdirSync(directory).length, 1)
  const second = await runtime(true)
  second.root.systemPrompt.variable('model', () => 'SECOND')
  second.rules.replace(source(['B {{model}}']))
  const restored = replaySessionFixture(second.root, {
    id: session.id,
    header: session.header,
    events: session.snapshotEvents(),
    inheritedEventCount: session.inheritedEventCount,
    eventState: 'shared-frozen',
  })
  const assembled = await second.root.systemPrompt.assemble({ session: restored })
  assert.equal(assembled.sections.find(entry => entry.text.startsWith('B ')).name, original)
  const forkData = await session.readonlyView().fork('cold-fork', { at: session.seq - 1 })
  const fork = Session.fromData(forkData, { mode: 'create' })
  t.after(() => forkData.close())
  const forked = await second.root.systemPrompt.assemble({ session: fork })
  assert.equal(forked.sections.find(entry => entry.text.startsWith('B ')).name, original)
})

test('统一规则：缺失真实会话的 not 保持未知，any 中已知 true 分支仍能执行', async () => {
  const unknown = [{ scope: { audience: 'main' } }, { phase: { promoted: false } }, { session: { type: 'user/message', present: true } }]
  for (const when of [...unknown.map(node => ({ not: node })), { notAny: unknown }, { any: [{ not: unknown[0] }, { scope: { modelScope: 'all' } }] }]) {
    const h = harness()
    const rules = compileRules([{ id: 'missing-context', if: when, then: [
      { id: 'stream', kind: 'stream-output', text: 'REPLACED', mode: 'replace' },
      { id: 'end', kind: 'inject-text', config: { layer: 'subagent-end', text: 'OBSERVED' } },
    ] }])
    const dispose = mountRuleSources(h.ctx, [{ moduleId: 'module', rules }])
    let nextCalls = 0
    const result = h.run('llm/stream', [{ model: 'deepseek-chat' }], () => { nextCalls++; return [] })
    const chunks = []; for await (const chunk of result) chunks.push(chunk)
    const knownTrue = Object.hasOwn(when, 'any')
    assert.equal(nextCalls, knownTrue ? 0 : 1)
    assert.equal(chunks.some(chunk => chunk.text === 'REPLACED'), knownTrue)
    await h.emit('subagent/end', { id: 'absent-child', runId: 'unknown-run' })
    assert.equal(h.infos.some(message => message.includes('observe only')), knownTrue)
    assert.equal(h.warnings.some(message => message.includes('observe only')), false)
    dispose()
  }
  const missingFacts = [
    { names: { allow: ['bash'] } },
    { not: { text: { subject: 'toolResult', keys: ['blocked'] } } },
    { not: { source: { kind: 'user' } } },
  ]
  for (const when of [...missingFacts, { any: [missingFacts[1], { scope: { modelScope: 'all' } }] }]) {
    const h = harness()
    const action = { id: 'request', kind: 'request-params', modelScope: 'all', patch: { maxTokens: 123 } }
    const rule = compileRules([{ id: 'missing-facts', if: when, then: [action] }])[0]
    const dispose = mountRuleSources(h.ctx, [{ moduleId: 'facts', rules: [rule] }])
    const result = await h.run('agent/request', [{ agent: actor() }], () => ({ maxTokens: 77 }))
    assert.deepEqual(result, { maxTokens: Object.hasOwn(when, 'any') ? 123 : 77 }, '请求执行点缺name/text/source事实时不能经正向或not执行动作')
    dispose()
    const nested = compileRules([{ id: 'nested', then: [{ if: when, then: [action], else: [{ ...action, id: 'other', patch: { maxTokens: 456 } }] }] }])
    const release = mountRuleSources(h.ctx, [{ moduleId: 'facts', rules: nested }])
    assert.deepEqual(await h.run('agent/request', [{ agent: actor() }], () => ({ maxTokens: 77 })), result)
    release()
  }
  const matchingRule = when => compileRules([{ id: 'known-facts', if: when, then: [{ id: 'request', kind: 'request-params', patch: {} }] }])[0]
  const unrelated = ruleFrame('agent/request', [{ name: 'bash', source: { kind: 'user' }, resultText: 'text' }, {}])
  for (const condition of missingFacts) assert.equal(ruleMatches(matchingRule(condition), unrelated), false, '同名参数不能补齐当前通道缺少的事实')
  assert.equal(ruleMatches(matchingRule(missingFacts[1]), ruleFrame('tools/post-execute', [{ agent: actor(), name: 'bash' }, { content: [] }])), true, '合法空工具结果是已知空文本，不是缺事实')
  const inbox = source => ruleFrame('agent/inbox/inserted', [{ agent: actor(), message: { source, content: [] } }])
  const blocked = { source: { plugin: 'blocked' } }
  assert.equal(ruleMatches(matchingRule({ not: blocked }), inbox({ kind: 'user' })), true, '已知source对象明确没有plugin可以判断')
  assert.equal(ruleMatches(matchingRule(blocked), inbox({ kind: 'plugin:blocked' })), true)
  assert.equal(ruleMatches(matchingRule(blocked), inbox({ kind: 'plugin:blocked', plugin: 'other' })), false)
})

test('移除停止序列按数组内容和顺序比较，相同补丁不消耗次数', async t => {
  const h = harness(), agent = actor()
  const rules = compileRules([{ id: 'request', then: [
    { id: 'patch', kind: 'request-params', patch: { stop: ['a', 'b'] }, maxPerTurn: 1 },
    { id: 'clear', kind: 'request-params', unset: { stop: ['a', 'b'] } },
  ] }])
  t.after(mountRuleSources(h.ctx, [{ moduleId: 'm', rules }]))
  const request = stop => h.run('agent/request', [{ agent }], () => ({ stop }))
  assert.deepEqual(await request(['a', 'b']), {})
  assert.deepEqual(await request(['x']), {})
  assert.deepEqual(await request(['b', 'a']), { stop: ['b', 'a'] })
})

test('子代理结束通知按模块独立去重，撤回规则释放启动监听', async t => {
  const texts = []
  const main = { ...actor(), inject: message => texts.push(message.content[0].text) }
  const child = { session: { id: 'child', header: { origin: 'subagent', parentSession: 'session' } } }
  const h = harness({ agents: new Map([['session', main], ['child', child]]) })
  const runtime = createRuleRuntime(h.ctx)
  t.after(() => runtime.dispose())
  runtime.replace(['one', 'two'].map(moduleId => ({ moduleId, rules: compileRules([{ id: 'end', then: [
    textAction('notice', moduleId, { layer: 'subagent-end', params: { action: 'inject-main' } }),
  ] }]) })))
  const info = { id: 'child', runId: 'run' }
  await h.emit('subagent/start', info)
  await h.emit('subagent/end', info)
  await h.emit('subagent/end', info)
  assert.deepEqual(texts, ['one', 'two'])
  runtime.replace([])
  assert.equal(h.events.get('subagent/start').length, 0)
})

test('T15：dedupe=session 从已投递历史恢复，后续请求仍保持去重', async () => {
  const h = harness()
  const rules = compileRules([{ id: 'persisted', then: [
    textAction('persisted', 'PERSISTED', { dedupe: 'session', position: 'before-all' }),
    textAction('sibling', 'SIBLING', { name: '同级提示', dedupe: 'session', position: 'before-all' }),
  ] }])
  const dispose = mountRuleSources(h.ctx, [{ moduleId: 'module', rules }])
  const agent = actor()
  const events = [{
    type: 'user/message',
    seq: 1,
    data: { message: { id: 'm1', role: 'user', source: { kind: 'prompt-tool', moduleId: 'module', ruleId: 'persisted',
      actionId: 'persisted', form: 'notice', summary: '已投递' }, content: [{ type: 'text', text: 'PERSISTED' }] } },
  }]
  agent.session.snapshotEvents = () => events
  const step = async () => {
    const decision = await h.run('agent/pre-step', [{ agent }], () => ({
      kind: 'enter', messages: [{ id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER' }] }],
    }))
    return { source: decision.messages[0].source, texts: decision.messages.flatMap(message => message.content.map(block => block.text)) }
  }
  const first = await step()
  assert.deepEqual(first.texts, ['SIBLING', 'USER'], '整表命中已投递的那条 → 不注入；同位置兄弟照常')
  assert.deepEqual(first.source, { kind: 'prompt-tool', moduleId: 'module', ruleId: 'persisted', actionId: 'sibling', form: 'notice', summary: 'module / 同级提示' })
  const second = await step()
  assert.deepEqual(second.texts, first.texts, '第二步的注入层、次数与同位置兄弟都不变')
  dispose()

  const shared = compileRules([{ id: 'shared', then: ['a', 'b'].map(id =>
    textAction(id, id, { identity: { field: 'plugin', value: 'same' }, position: 'before-all', dedupe: 'session' })) }])
  const release = mountRuleSources(h.ctx, [{ moduleId: 'module', rules: shared }])
  const initial = await step()
  assert.deepEqual(initial.texts, ['a', 'b', 'USER'])
  assert.equal(initial.source.plugin, 'same')
  assert.equal(initial.source.actionId, 'a')
  events.push({ type: 'user/message', seq: 2, data: { role: 'user', source: initial.source, content: [{ type: 'text', text: 'a' }] } })
  assert.deepEqual((await step()).texts, ['b', 'USER'], '相同来源名不能代替各自的去重身份')
  release()
})

test('if/then/else：条件命中执行 then、不命中执行 else', async () => {
  const rules = compileRules([{
    id: 'branch',
    if: { scope: { audience: 'subagent' } },
    then: [{ id: 'sub', kind: 'request-params', patch: { maxTokens: 11 } }],
    else: [{ id: 'main', kind: 'request-params', patch: { maxTokens: 22 } }],
  }])
  const h = harness()
  const dispose = mountRuleSources(h.ctx, [{ moduleId: 'branch-module', rules }])
  const agentAt = depth => ({ session: { id: 's', header: depth === 0 ? {} : { delegationDepth: depth }, snapshotEvents: () => [] }, options: { model: 'deepseek-chat' } })
  const call = agent => h.run('agent/request', [{ agent }], () => ({ maxTokens: 5 }))
  assert.deepEqual(await call(agentAt(1)), { maxTokens: 11 }, '子代理命中 then')
  assert.deepEqual(await call(agentAt(0)), { maxTokens: 22 }, '主会话走 else')
  dispose()
})

test('规则来源挂载失败携带模块身份，并撤回此前的段、变量和订阅', () => {
  const registrations = new Set()
  const rejection = new Error('宿主拒绝第二个规则段')
  let sections = 0
  const register = (name) => { registrations.add(name); return () => registrations.delete(name) }
  const h = harness({ systemPrompt: {
    variable: name => register(name),
    section: ({ name }) => { if (++sections === 2) throw rejection; return register(name) },
  } })
  const sources = ['a-healthy', 'z-broken'].map(moduleId => ({ moduleId, rules: compileRules([
    { id: `${moduleId}-rule`, then: [textAction(`${moduleId}-text`, 'BODY', { layer: 'system-section' })] },
  ], { moduleId }) }))
  assert.throws(() => mountRuleSources(h.ctx, sources), error => {
    assert.equal(error.moduleId, 'z-broken')
    assert.equal(error.message, rejection.message)
    assert.equal(error.cause, rejection)
    return true
  })
  assert.equal(registrations.size, 0, '已取得的官方段和占位变量全部撤回')
  assert.ok([...h.events.values()].every(list => list.length === 0), '自建晋升池和规则订阅全部撤回')

  const shared = harness()
  const on = shared.ctx.on
  let subscriptions = 0
  shared.ctx.on = (...args) => {
    if (args[0] === 'session/event' && ++subscriptions === 2) throw rejection
    return on(...args)
  }
  const observed = compileRules([{ id: 'count', if: { count: { of: 'tool-call', min: 1 } }, then: [textAction('count-text', 'BODY')] }])
  assert.throws(() => mountRuleSources(shared.ctx, [{ moduleId: 'observed', rules: observed }]), error => {
    assert.equal(error, rejection, '公共观察订阅失败保留原错误，不猜测某个模块')
    assert.equal(error.moduleId, undefined)
    return true
  })
  assert.ok([...shared.events.values()].every(list => list.length === 0), '观察订阅失败也撤回此前自建池的订阅')
})

test('variablesEnabled=false 停止读取持久变量：内建与空占位保留，同批其他模块照常', async () => {
  const module = variablesEnabled => compileRules([{ id: 'vars', then: [
    textAction('vars-text', 'owner={{owner}} other={{other}} home={{DSH_HOME}}', { position: 'after-all' }),
  ] }], { variables: { owner: 'MODULE' }, variablesEnabled })
  const h = harness()
  const dispose = mountRuleSources(h.ctx, [
    { moduleId: 'off-module', rules: module(false) },
    { moduleId: 'on-module', rules: module(true) },
  ], { variableStore: { read: () => ({ module: { owner: 'CURRENT' }, global: { other: 'OTHER' }, effective: { owner: 'CURRENT', other: 'OTHER' } }) } })
  const agent = actor()
  const messages = [{ id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER' }] }]
  const texts = (await h.run('agent/pre-step', [{ agent, messages }], () => ({ kind: 'enter', messages })))
    .messages.flatMap(message => message.content.map(block => block.text))
  dispose()
  const ownerLines = texts.filter(text => text.startsWith('owner=')).sort()
  assert.equal(texts.includes('USER'), true, '用户消息原样保留')
  assert.equal(ownerLines.length, 2, '同会话两个模块都注入：停用不影响其他模块')
  assert.equal(texts.filter(text => text.includes('{{DSH_HOME}}')).length, 0, '内置事实两边都真的解析（不残留字面）')
  assert.deepEqual(ownerLines.map(line => line.replace(/home=.*/, 'home=<resolved>')), [
    'owner= other={{other}} home=<resolved>',
    'owner=CURRENT other=OTHER home=<resolved>',
  ], '停用模块不读取变量，启用模块使用 adapter 的当前快照')
})

test('辅助派遣按时机匹配，使用命中动作的正文，撤回时中止旧派遣', t => {
  const agent = actor(), runtime = createRuleRuntime(harness().ctx, { agent })
  t.after(() => runtime.dispose())
  const action = { id: 'send', kind: 'auxiliary-dispatch', task: 'review', text: 'check', inputVariable: 'brief', outputVariable: 'result' }
  const compile = (...then) => compileRules([{ id: 'task', then }])
  const organize = { id: 'organize', kind: 'auxiliary-dispatch', task: 'memory-organize', text: 'summarize' }
  runtime.replace([{ moduleId: 'a', rules: compileRules([
    { id: 'late', then: [{ ...action, task: 'last', channelOrder: 30 }, { ...organize, channelOrder: 30, assistedInputTarget: 300 }] },
    { id: 'early', then: [{ ...action, task: 'first', channelOrder: 10 }] },
    { id: 'middle', then: [{ ...organize, text: 'first prompt', channelOrder: 20, assistedInputTarget: 200 }] },
  ]) }])
  const ordered = auxiliaryDispatches([agent], ['a'], 'turn-end')
  assert.deepEqual(ordered.map(item => item.task), ['first', 'memory-organize', 'last'])
  assert.deepEqual([ordered[1].inputTarget, ordered[1].text], [200, 'first prompt'])
  for (const invalid of [{ task: ' ' }, { trigger: 'other' }, { trigger: 'manual' }, { trigger: null }, { inputVariable: '' }, { outputVariable: 'constructor' }, { task: 'memory-organize' }, { waterfallPosition: 'outermost' }]) {
    assert.throws(() => compile({ ...action, ...invalid }))
  }
  assert.throws(() => compile({ ...organize, trigger: 'interval' }))
  runtime.replace([{ moduleId: 'a', rules: compile(action, { ...organize, trigger: 'manual' }, { ...action, id: 'timer', text: 'translate', trigger: 'interval' }) }])
  const tasks = auxiliaryDispatches([agent], ['a'], 'turn-end')
  assert.deepEqual(tasks.map(item => item.text), ['check'])
  const periodic = auxiliaryDispatches([agent], ['a'], 'interval')
  assert.deepEqual(periodic.map(item => item.text), ['translate'])
  runtime.replace([])
  assert.ok(tasks[0].signal.aborted && periodic[0].signal.aborted)
})

test('动作声明白名单：未知键、对象形态 match 与带 kind 的分支节点编译期拒绝', async () => {
  assert.throws(() => compileRules([{ id: 'send', then: [{ id: 'task', kind: 'auxiliary-dispatch', task: 'unknown', text: 'test' }] }]))
  const dispatch = assistedInputTarget => compileRules([{ id: 'send', then: [
    { id: 'task', kind: 'auxiliary-dispatch', task: 'memory-organize', text: 'test', assistedInputTarget },
  ] }])
  assert.doesNotThrow(() => dispatch(32768))
  for (const invalid of [0, 32769, 1.5, '4096', null]) assert.throws(() => dispatch(invalid), /assistedInputTarget/)
  for (const text of [undefined, '  ', 1]) assert.throws(() => compileRules([{ id: 'prompt', then: [
    { id: 'body', kind: 'auxiliary-dispatch', task: 'memory-organize', text },
  ] }]))
  assert.throws(() => compileRules([{ id: 'gate', then: [
    { id: 'deny', kind: 'tool-gate', decision: 'deny', toolName: 'read' },
  ] }]), /action deny: unknown config key\(s\) toolName — allowed keys: .*reason/)
  assert.throws(() => compileRules([{ id: 'req', then: [
    { id: 'patch', kind: 'request-params', patch: { maxTokens: 10 }, when: { scope: { modelScope: 'pro' } } },
  ] }]), /action patch: "when" 已退役，改用 "if"/)
  assert.throws(() => compileRules([{ id: 'req', then: [
    { id: 'p', kind: 'request-params', patch: { maxToken: 10 } },
  ] }]), /action p\.patch\.maxToken is not a LlmCallConfig field/)
  assert.throws(() => compileRules([{ id: 'req', then: [
    { id: 'u', kind: 'request-params', unset: { temperture: 0.5 } },
  ] }]), /action u\.unset\.temperture is not a LlmCallConfig field/)
  assert.throws(() => compileRules([{ id: 'req', then: [
    { id: 'v', kind: 'request-params', patch: { maxTokens: 'ten' } },
  ] }]), /action v\.patch\.maxTokens has an invalid value/)
  const h = harness()
  const selected = { provider: 'local', model: 'selected-flash', reasoningEffort: 'high' }
  const release = mountRuleSources(h.ctx, [{ moduleId: 'request', rules: compileRules([{ id: 'req', then: [
    { id: 'r', kind: 'request-params', replace: true, patch: { temperature: 0.3 } },
  ] }]) }])
  assert.deepEqual(await h.run('agent/request', [{ agent: actor() }], () => ({ ...selected, maxTokens: 1, stop: ['END'] })),
    { ...selected, temperature: 0.3 })
  release()
  assert.equal(compileRules([{ id: 'req', then: [
    { id: 'r', kind: 'request-params', replace: true, patch: { provider: 'deepseek', model: 'deepseek-pro' } },
  ] }]).length, 1)
  for (const value of ['yes', 1, null]) {
    assert.throws(() => compileRules([{ id: 'req', then: [
      { id: 'r', kind: 'request-params', replace: value, patch: { maxTokens: 10 } },
    ] }]), /r\.replace must be a boolean \(省略 = false\)/)
  }
  assert.throws(() => compileRules([{ id: 'r', then: [textAction('a', 'A', { typoKey: 1 })] }]),
    /action a config: unknown config key\(s\) typoKey — allowed keys: .*text/)
  assert.throws(() => compileRules([{ id: 'r', then: [
    { id: 'a', kind: 'assembly', prepend: true, target: { sections: { remove: ['x'] } } },
  ] }]), /`prepend` 已取消.*waterfallPosition: outermost/)
  assert.throws(() => compileRules([{ id: 'r', then: [textAction('a', 'A', { prepend: true })] }]),
    /`prepend` 已取消.*waterfallPosition: outermost/)
  for (const value of [() => true, 'x', { keys: ['x'] }]) {
    assert.throws(() => compileRules([{ id: 'strip', then: [
      { id: 'a', kind: 'assembly', match: value, target: { sections: { remove: ['x'] } } },
    ] }]), /action a\.match 已取消.*rule\.if/, `match=${typeof value} 也要拒绝并指回 rule.if`)
  }
  for (const [field, value] of [['enabled', true], ['group', 'g'], ['exclusive', true]]) {
    assert.throws(() => compileRules([{ id: 'r', then: [textAction('a', 'A', { [field]: value })] }]), new RegExp(`rule\\.${field}`))
  }
  assert.equal(compileRules([{ id: 'r', group: 'g', exclusive: true, then: [textAction('a', 'A')] }]).length, 1)
  for (const key of ['if', 'then', 'else']) {
    const node = { id: 'a', kind: 'tool-gate', decision: 'deny', [key]: key === 'if' ? { scope: { audience: 'main' } } : [] }
    assert.throws(() => compileRules([{ id: 'g', then: [node] }]), /action a 写了 .*分支必须写成无 `kind` 的节点/)
  }
})

test('promptToolSections 迁至 sessionData：不进客户端投影、跨真实冷恢复正常、单键异常隔离且缺服务保守降级', async t => {
  const previousHome = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'pt-section-data-'))
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  })
  const source = texts => [{ moduleId: 'authored', rules: compileRules([{ id: 'added', then: [
    { kind: 'assembly', id: 'add', target: { sections: { add: texts.map(text => ({ name: 'brief', text })) } } },
    { kind: 'assembly', id: 'append', target: { sections: { append: [{ name: 'brief', text: 'APPEND' }] } } },
  ] }]) }]
  const startPersisted = async () => {
    const root = new Context()
    await root.use(SessionStore)
    await root.use(SessionPersistence, { root: join(home, 'sessions'), compression: 'none' })
    await root.use(SessionDataPersisted)
    await root.use(SessionProjections)
    await root.use(SystemPrompt, { includeHarnessIdentity: false })
    const rules = createRuleRuntime(root)
    return { root, rules }
  }

  const first = await startPersisted()
  const siblingDisposer = first.root.sessionData.register({
    key: 'siblingCount',
    init: () => 0,
    apply: state => state + 1,
  })
  const session = await createLiveSession(first.root, { id: 'cold-session-data' })
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  first.root.systemPrompt.variable('model', () => 'FIRST')
  first.rules.replace(source(['A {{model}}', 'B {{model}}']))
  const admitted = await first.root.systemPrompt.assemble({ session })
  const original = admitted.sections.find(entry => entry.text.startsWith('B ')).name
  for (const { message, intent } of admitted.systemUpdates(false)) {
    session.append('system/message', { turn: 1, step: 1, message }, intent)
  }
  assert.equal('promptToolSections' in first.root.sessionProjections.getProjections(session).values, false, '不发布到客户端投影通道')
  const stateEntry = session.readonlyView().getState('promptToolSections')
  assert.equal(stateEntry?.meta.error, false)
  assert.ok(Array.isArray(stateEntry?.value) && stateEntry.value.length > 0)
  assert.equal(session.readonlyView().getState('siblingCount')?.value, session.seq)
  await siblingDisposer()
  first.rules.dispose()
  await first.root.fiber.dispose()

  const second = await startPersisted()
  t.after(async () => { second.rules.dispose(); await second.root.fiber.dispose() })
  second.root.systemPrompt.variable('model', () => 'SECOND')
  second.rules.replace(source(['B {{model}}']))
  const reopened = await second.root.sessionData.open('cold-session-data', { mode: 'write' })
  t.after(() => reopened.close())
  const restored = Session.fromData(reopened, { mode: 'restore' })
  const assembled = await second.root.systemPrompt.assemble({ session: restored })
  assert.equal(assembled.sections.find(entry => entry.text.startsWith('B ')).name, original, '跨真实冷恢复保留原章节身份')
  assert.equal('promptToolSections' in second.root.sessionProjections.getProjections(restored).values, false)

  const isolated = new Context()
  const warnings = []
  isolated.logger = { warn: msg => warnings.push(msg), info() {}, error() {}, debug() {} }
  await isolated.use(SessionStore)
  await isolated.use(MemorySessionDataService)
  await isolated.use(SessionProjections)
  await isolated.use(SystemPrompt, { includeHarnessIdentity: false })
  const isolatedRules = createRuleRuntime(isolated)
  t.after(async () => { isolatedRules.dispose(); await isolated.fiber.dispose() })
  const { z } = await import('zod')
  isolated.sessionData.register({
    key: 'promptToolSections',
    stateVersion: 3,
    stateSchema: z.array(z.object({ name: z.string(), order: z.number(), body: z.string().optional(), messageId: z.string().optional() })),
    init: () => [],
    apply: (_state, event) => {
      if (event.type === 'system/message') throw new Error('boom-section-state')
      return []
    },
  })
  isolated.sessionData.register({
    key: 'healthySibling',
    init: () => 0,
    apply: state => state + 1,
  })
  const brokenSession = await createLiveSession(isolated, { id: 'broken-section-state' })
  brokenSession.append('turn/start', { turn: 1 })
  brokenSession.append('step/start', { turn: 1, step: 1 })
  isolatedRules.replace(source(['SAFE']))
  const firstBroken = await isolated.systemPrompt.assemble({ session: brokenSession })
  for (const { message, intent } of firstBroken.systemUpdates(false)) {
    brokenSession.append('system/message', { turn: 1, step: 1, message }, intent)
  }
  assert.equal(brokenSession.readonlyView().getState('promptToolSections')?.meta.error, true)
  const healthyBefore = brokenSession.readonlyView().getState('healthySibling')?.value
  const afterError = await isolated.systemPrompt.assemble({ session: brokenSession })
  assert.ok(afterError.sections.some(entry => entry.text.includes('SAFE')), '单键异常按空 prefix 隔离后仍可正常装配')
  assert.ok(warnings.some(msg => String(msg).includes('isolating with empty prefix')), '单键异常须记录一次告警')
  const warnCountAfterFirst = warnings.length
  await isolated.systemPrompt.assemble({ session: brokenSession })
  assert.equal(warnings.length, warnCountAfterFirst, '同一会话单键异常只告警一次')
  brokenSession.append('step/end', { turn: 1, step: 1 })
  const healthyAfter = brokenSession.readonlyView().getState('healthySibling')
  assert.equal(healthyAfter?.meta.error, false)
  assert.equal(healthyAfter?.value, healthyBefore + 1, '单键异常不破坏同会话其它 sessionData 键')

  const degraded = new Context()
  const promptScope = degraded.isolate('sessionData')
  await promptScope.use(MemorySessionDataService)
  await promptScope.use(SessionProjections)
  await promptScope.use(SystemPrompt, { includeHarnessIdentity: false })
  const degradedRules = createRuleRuntime(degraded)
  t.after(async () => { degradedRules.dispose(); await degraded.fiber.dispose() })
  degradedRules.replace(source(['DEGRADED']))
  assert.equal(degraded.get('sessionData'), undefined)
  const sessionWithoutRootData = await createUnpublishedSession(promptScope, { id: 'no-session-data' })
  const fallback = await promptScope.systemPrompt.assemble({ session: sessionWithoutRootData })
  assert.ok(fallback.sections.some(entry => entry.text.includes('DEGRADED')), '缺失 sessionData 时保守降级')
})
