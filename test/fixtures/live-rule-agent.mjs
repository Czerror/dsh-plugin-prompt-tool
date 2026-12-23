import assert from 'node:assert/strict'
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
import { createRuleRuntime } from '../../src/engine/rule-runtime.ts'

const peer = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-agent-loop'))
const { default: Sessions } = await import(pathToFileURL(peer.resolve('@deepseek-ai/dsh-session-store')).href)

/** @param {import('node:test').TestContext} t @param {string} [cwd] */
export async function startRuleAgent(t, cwd) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  for (const service of [Llm, Sessions, MemorySessionDataService, Projections, SystemPrompt, Tools, native, Agents, Loop]) await ctx.plugin(service)
  const sessionId = /** @type {import('@deepseek-ai/dsh-agent').CreateAgentOptions['sessionId']} */ ('reload')
  const { agent } = await ctx.agents.create({ sessionId, meta: { cwd }, agentOptions: { provider: 'local', model: 'selected-flash' } })
  /** @type {import('../../src/engine/rule-runtime.ts').RuleOutcomeReport[]} */
  const reports = []
  const runtime = createRuleRuntime(agent.ctx, { agent, onOutcome: report => reports.push(report) })
  t.after(() => runtime.dispose())
  const run = async () => {
    reports.length = 0
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'start' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    const events = agent.session.snapshotEvents()
    const end = events.findLast(e => e.type === 'turn/end')?.data.reason
    assert.deepEqual(end, { kind: 'completed' })
    return events.filter(e => e.type === 'assistant/message').map(e => {
      const first = e.data.message.content[0]
      assert.equal(first?.type, 'text')
      return first.text
    })
  }
  return { ctx, agent, runtime, reports, run }
}
