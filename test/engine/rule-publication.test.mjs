import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Agents from '@deepseek-ai/dsh-agent'
import Loop from '@deepseek-ai/dsh-agent-loop'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import Llm, { createUserMessage } from '@deepseek-ai/dsh-llm'
import Projections from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as native from '@deepseek-ai/dsh-tool-registry-native'
import Tools from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { isolatedHome } from '../fixtures/host-harness.mjs'
import { compileRules } from '../../engine/rule-spec.mjs'
import { createRuleRuntime } from '../../engine/rule-runtime.mjs'

const peer = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-agent-loop'))
const { default: Sessions } = await import(pathToFileURL(peer.resolve('@deepseek-ai/dsh-session-store')).href)

async function start(t) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  for (const service of [Llm, Sessions, MemorySessionDataService, Projections, SystemPrompt, Tools, native, Agents, Loop]) await ctx.plugin(service)
  const { agent } = await ctx.agents.create({ sessionId: 'reload', agentOptions: { provider: 'local', model: 'selected-flash' } })
  const reports = []
  const runtime = createRuleRuntime(agent.ctx, { agent, onOutcome: report => reports.push(report) })
  t.after(() => runtime.dispose())
  const run = async () => {
    reports.length = 0
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'start' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    const events = agent.session.snapshotEvents()
    const end = events.findLast(e => e.type === 'turn/end').data.reason
    assert.equal(end.kind, 'completed', end.error?.message)
    return events.filter(e => e.type === 'assistant/message').map(e => e.data.message.content[0].text)
  }
  return { ctx, agent, runtime, reports, run }
}

const source = (moduleId, rules) => ({ moduleId, rules: compileRules(rules, { moduleId }) })
const reply = text => ({ id: 'reply', kind: 'stream-output', mode: 'replace', text })
const fallback = { id: 'fallback', then: [reply('fallback')] }

test('同轮更新另一条规则保留动作限次，下一轮重新计数', async t => {
  const { agent, runtime, run } = await start(t)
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
  const { runtime, reports, run } = await start(t)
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

test('请求只改有效控制项，保留已选模型和推理强度并报告不适用的字段', async t => {
  const { agent, runtime, run, reports } = await start(t)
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

test('模块共享搜索工具并独立撤回，停用工具只影响指定受众的后续声明', async t => {
  const { moduleRoot } = isolatedHome('registered-tools-')
  const { createAgentAssembly } = await import('../../src/runtime/agent-assembly.ts')
  const { materializeModuleDefinition } = await import('../../src/host/module-slices.ts')
  const { ctx, agent } = await start(t)
  const child = (await ctx.agents.create({ sessionId: 'worker', meta: { delegationDepth: 1 },
    agentOptions: { provider: 'local', model: 'baseline', subagentDepth: 1 } })).agent
  const enabled = ['a', 'b']
  for (const id of [...enabled, 'child-policy']) {
    const dir = join(moduleRoot, id)
    mkdirSync(dir, { recursive: true })
    const declaration = id === 'child-policy'
      ? { use: 'plugin.tool-search', mode: 'disable', audience: 'subagent' }
      : { use: 'plugin.tool-search' }
    writeFileSync(join(dir, 'module.yml'), JSON.stringify({ id, name: id, capabilities: [declaration], rules: [] }))
    materializeModuleDefinition(dir)
  }
  const assembly = createAgentAssembly(ctx, { moduleRoot, enabledModules: () => enabled })
  t.after(() => assembly.dispose())
  await assembly.settled()
  await assembly.refresh()
  const registered = ctx.tools.get('tool_search', agent)
  assert.ok(registered)
  assert.ok(ctx.tools.get('tool_search', child))
  assert.equal(assembly.capabilityStatus('a').find(status => status.agentId === agent.id)?.state, 'mounted')
  enabled.shift()
  await assembly.refresh()
  assert.equal(ctx.tools.get('tool_search', agent), registered)
  const visible = async target => {
    const toolStep = ToolStep.capture(target.ctx.tools, target)
    const result = await target.ctx.systemPrompt.assemble({ agent: target, scope: target, toolStep, modelSelection: target.model.current() })
    return result.tools.some(tool => tool.name === 'tool_search')
  }
  enabled.push('child-policy')
  await assembly.refresh()
  assert.equal(await visible(agent), true)
  assert.equal(await visible(child), false)
  enabled.pop()
  await assembly.refresh()
  assert.equal(await visible(child), true)
  enabled.pop()
  await assembly.refresh()
  assert.equal(ctx.tools.get('tool_search', agent), undefined)
  assert.equal(ctx.tools.get('tool_search', child), undefined)
})
