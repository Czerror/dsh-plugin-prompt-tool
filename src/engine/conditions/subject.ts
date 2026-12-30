import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ObservedSession, ConditionInput } from '../compile/condition-tree.ts'
import type { WarnOnce } from '../shared.ts'
import { SUBJECT_FIELDS, lastAssistantText, subagentTextOf, toolArgsText, userMessagesText } from '../condition-facts.ts'
import { extractText } from '../shared.ts'
import { toolStepFor } from '../tool-scope.ts'

interface SubjectAgent extends Pick<Agent, 'model' | 'options' | 'ctx'> {
  session?: ObservedSession
}
interface ModelInput {
  agent?: SubjectAgent
  model?: string | Agent['model']
  modelSelection?: { model?: string }
  toolSet?: unknown
  step?: unknown
}
interface HostInput extends ModelInput {
  id?: string
  sessionId?: string
  provider?: string
  name?: string
  message?: { source?: { kind?: string; plugin?: string } }
  messages?: unknown[]
  arguments?: unknown
  config?: { model?: string }
  reason?: { kind?: string }
  exec?: ModelInput
  owner?: object
}
interface AgentStore { get?(id: string): SubjectAgent | undefined }
interface AgentSource { agents?: AgentStore; get?(name: 'agents'): AgentStore | undefined }
type ChannelArgs = readonly HostInput[]
type Reader = (args: ChannelArgs, ctx?: AgentSource) => unknown
type Readers = Record<string, Reader>
interface SubjectInput extends ModelInput {
  channel?: string
  session?: ObservedSession
  [SUBJECT_MARK]?: boolean
}

const subagentAgent = (args: ChannelArgs, ctx?: AgentSource) => {
  const id = args[0]?.id
  if (typeof id !== 'string' || id.length === 0) return undefined
  return (ctx?.get?.('agents') ?? ctx?.agents)?.get?.(id) ?? undefined
}

const streamAgent = (args: ChannelArgs, ctx?: AgentSource) => {
  const call = args[0]
  if (call?.agent !== undefined) return call.agent
  if (typeof call?.sessionId !== 'string') return undefined
  return (ctx?.get?.('agents') ?? ctx?.agents)?.get?.(call.sessionId)
}

const modelString = (value: unknown) => typeof value === 'string' && value.trim().length > 0 ? value : undefined

export function modelOf(input: unknown, active?: unknown, allowFallback = true): string | undefined {
  const payload = input as SubjectInput | undefined
  const agent = (active === undefined ? payload?.agent ?? payload : active) as SubjectAgent | undefined
  if (payload?.[SUBJECT_MARK] === true) return modelString(payload.model)
  const step = toolStepFor(payload, agent)
  if (step === null || step?.status === 'closed') return undefined
  if (step !== undefined) return modelString(step.modelSelection?.model)
  if (payload?.modelSelection?.model !== undefined) return modelString(payload.modelSelection.model)
  if (Object.hasOwn(payload ?? {}, 'model') && (payload !== agent || typeof (payload?.model as Agent['model'] | undefined)?.current !== 'function')) return modelString(payload?.model)
  if (payload != null && (Object.hasOwn(payload, 'modelSelection') || payload.toolSet != null || payload.step !== undefined)) return undefined
  if (!allowFallback) return undefined
  return modelString(agent?.model?.current?.()?.model) ?? modelString(agent?.options?.model)
}

const SUBAGENT_FACTS: Readers = {
  name: (args) => {
    const provider = args[0]?.provider
    return typeof provider === 'string' && provider.length > 0 ? provider : undefined
  },
  agent: subagentAgent,
  session: (args, ctx) => subagentAgent(args, ctx)?.session,
  model: (args, ctx) => modelOf(args[0], subagentAgent(args, ctx)),
}

const TOOL_RESULT = {
  facts: { agent: args => args[0]?.agent, name: args => args[0]?.name, model: args => modelOf(args[0], undefined, false) },
  text: { argsText: args => toolArgsText(args[0]?.arguments), resultText: args => extractText(args[1]) },
} satisfies { facts: Readers; text: Readers }

const CHANNELS: Record<string, { facts: Readers; text?: Readers }> = {
  'system-prompt/assemble': { facts: { agent: args => args[1]?.agent } },
  'agent/request': { facts: { agent: args => args[0]?.agent } },
  'agent/request-finish': {
    facts: { agent: args => args[0]?.agent, name: args => args[0]?.reason?.kind, model: args => args[0]?.config?.model },
  },
  'agent/pre-step': {
    facts: { agent: args => args[0]?.agent },
    text: { userText: args => userMessagesText(args[0]?.messages) },
  },
  'agent/inbox/inserted': {
    facts: { agent: args => args[0]?.agent, source: args => args[0]?.message?.source },
    text: { userText: args => userMessagesText([args[0]?.message]) },
  },
  'agent/turn-stopping': {
    facts: { agent: args => args[0]?.agent },
    text: { assistantText: args => lastAssistantText(args[0]?.agent?.session) },
  },
  'tools/pre-execute': {
    facts: { agent: args => args[0]?.agent, name: args => args[0]?.name },
    text: { argsText: args => toolArgsText(args[0]?.arguments) },
  },
  'tools/post-execute': TOOL_RESULT,
  'tools/result': TOOL_RESULT,
  'tools/ptc-dispatch-log': {
    facts: { agent: args => args[0]?.agent, name: args => args[0]?.name, model: args => modelOf(args[0]?.exec, args[0]?.agent, false) },
    text: { resultText: args => extractText(args[0]) },
  },
  'ptc-runtime/state-lost': { facts: { agent: args => args[0]?.owner } },
  'session/event': { facts: { session: args => args[0] } },
  'llm/stream': { facts: { model: args => modelOf(args[0], undefined, false), agent: streamAgent } },
  'subagent/start': { facts: SUBAGENT_FACTS, text: { subagentText: args => subagentTextOf(args[0]) } },
  'subagent/end': { facts: SUBAGENT_FACTS, text: { subagentText: args => subagentTextOf(args[0]) } },
}

const SUBJECT_OF_FIELD = Object.fromEntries(Object.entries(SUBJECT_FIELDS).map(([subject, field]) => [field, subject]))

export const FACT_PREDICATE_SUBJECTS = { names: 'name', source: 'source' }

const FACT_SUBJECTS = Object.values(FACT_PREDICATE_SUBJECTS)

export function channelTextSubjects(channel: string) {
  const fields = CHANNELS[channel]?.text
  if (fields === undefined) return []
  return Object.keys(fields).map(field => SUBJECT_OF_FIELD[field]).filter(subject => subject !== undefined)
}

export function channelFactSubjects(channel: string) {
  const facts = CHANNELS[channel]?.facts
  if (facts === undefined) return []
  return FACT_SUBJECTS.filter(subject => Object.hasOwn(facts, subject))
}

function pickFields(readers: Readers, args: ChannelArgs, ctx?: AgentSource) {
  const out: Record<string, unknown> = {}
  for (const [field, read] of Object.entries(readers ?? {})) {
    const value = read(args, ctx)
    if (value !== undefined) out[field] = value
  }
  return out
}

const warnedChannels = new Set<string>()

const SUBJECT_MARK = Symbol('predicate-subject')

export function supportsField(input: unknown, group: 'facts' | 'text', field: string) {
  const subject = input as SubjectInput | undefined
  if (subject?.[SUBJECT_MARK] !== true) return true
  return Object.hasOwn(CHANNELS[subject.channel!]?.[group] ?? {}, field)
}

function attachText(subject: object, readers: Readers, args: ChannelArgs, ctx?: AgentSource) {
  for (const [field, read] of Object.entries(readers)) {
    Object.defineProperty(subject, field, {
      configurable: true,
      enumerable: true,
      get() {
        const value = read(args, ctx)
        Object.defineProperty(subject, field, { value, writable: true })
        return value
      },
    })
  }
}

export function subjectOf(channel: string, raw: readonly unknown[], warn?: WarnOnce, context?: unknown): ConditionInput {
  const args = raw as ChannelArgs
  const ctx = context as AgentSource | undefined
  const first = args[0]
  const base = first !== null && typeof first === 'object' && !Array.isArray(first) ? { ...first } : {}
  const spec = CHANNELS[channel]
  if (spec === undefined) {
    if (typeof warn === 'function' && !warnedChannels.has(channel)) {
      warnedChannels.add(channel)
      warn(`predicates: unknown channel ${JSON.stringify(channel)} — 无显式取法，退回「第一个实参即载荷」的旧语义`)
    }
    return { ...base, [SUBJECT_MARK]: true, channel, args }
  }
  const facts = pickFields(spec.facts, args, ctx)
  const payload = channel === 'system-prompt/assemble' ? args[1] : first
  const model = Object.hasOwn(spec.facts ?? {}, 'model') ? facts.model
    : modelOf(payload, facts.agent, !['llm/stream', 'tools/pre-execute'].includes(channel))
  const subject = { ...base, ...facts, model, [SUBJECT_MARK]: true, channel, args }
  if (spec.text !== undefined) attachText(subject, spec.text, args, ctx)
  return subject
}

export function agentOf(input: unknown): SubjectAgent | undefined {
  const payload = input as (SubjectAgent & SubjectInput) | undefined
  if (payload === null || typeof payload !== 'object') return undefined
  return payload[SUBJECT_MARK] === true ? payload.agent : payload
}

export function sessionOf(input: unknown): ObservedSession | undefined {
  const payload = input as (ObservedSession & SubjectInput) | undefined
  if (payload === null || typeof payload !== 'object') return payload
  if (payload[SUBJECT_MARK] !== true) return payload.session ?? payload
  return payload.session ?? payload.agent?.session
}
