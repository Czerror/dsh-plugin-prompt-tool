import { SUBJECT_FIELDS, lastAssistantText, subagentTextOf, toolArgsText, userMessagesText } from '../condition-facts.mjs'
import { extractText } from '../shared.mjs'
import { toolStepFor } from '../tool-scope.mjs'

const subagentAgent = (args, ctx) => {
  const id = args[0]?.id
  if (typeof id !== 'string' || id.length === 0) return undefined
  return (ctx?.get?.('agents') ?? ctx?.agents)?.get?.(id) ?? undefined
}

const streamAgent = (args, ctx) => {
  const call = args[0]
  if (call?.agent !== undefined) return call.agent
  if (typeof call?.sessionId !== 'string') return undefined
  return (ctx?.get?.('agents') ?? ctx?.agents)?.get?.(call.sessionId)
}

const modelString = value => typeof value === 'string' && value.trim().length > 0 ? value : undefined

/**
 * @param {unknown} payload
 * @param {unknown} [agent]
 * @param {boolean} [allowFallback]
 * @returns {string|undefined}
 */
export function modelOf(payload, agent = payload?.agent ?? payload, allowFallback = true) {
  if (payload?.[SUBJECT_MARK] === true) return modelString(payload.model)
  const step = toolStepFor(payload, agent)
  if (step === null || step?.status === 'closed') return undefined
  if (step !== undefined) return modelString(step.modelSelection?.model)
  if (payload?.modelSelection?.model !== undefined) return modelString(payload.modelSelection.model)
  if (Object.hasOwn(payload ?? {}, 'model') && (payload !== agent || typeof payload.model?.current !== 'function')) return modelString(payload.model)
  if (payload != null && (Object.hasOwn(payload, 'modelSelection') || payload.toolSet != null || payload.step !== undefined)) return undefined
  if (!allowFallback) return undefined
  return modelString(agent?.model?.current?.()?.model) ?? modelString(agent?.options?.model)
}

const SUBAGENT_FACTS = {
  name: (args) => {
    const provider = args[0]?.provider
    return typeof provider === 'string' && provider.length > 0 ? provider : undefined
  },
  agent: subagentAgent,
  session: (args, ctx) => subagentAgent(args, ctx)?.session,
  model: (args, ctx) => modelOf(args[0], subagentAgent(args, ctx)),
}

const CHANNELS = {
  'system-prompt/assemble': { facts: { agent: args => args[1]?.agent } },
  'agent/request': { facts: { agent: args => args[0]?.agent } },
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
  'tools/post-execute': {
    facts: { agent: args => args[0]?.agent, name: args => args[0]?.name },
    text: { argsText: args => toolArgsText(args[0]?.arguments), resultText: args => extractText(args[1]) },
  },
  'session/event': { facts: { session: args => args[0] } },
  'llm/stream': { facts: { model: args => modelOf(args[0], undefined, false), agent: streamAgent } },
  'subagent/start': { facts: SUBAGENT_FACTS, text: { subagentText: args => subagentTextOf(args[0]) } },
  'subagent/end': { facts: SUBAGENT_FACTS, text: { subagentText: args => subagentTextOf(args[0]) } },
}

const SUBJECT_OF_FIELD = Object.fromEntries(Object.entries(SUBJECT_FIELDS).map(([subject, field]) => [field, subject]))

export const FACT_PREDICATE_SUBJECTS = { names: 'name', source: 'source' }

const FACT_SUBJECTS = Object.values(FACT_PREDICATE_SUBJECTS)

/**
 * @param {string} channel
 * @returns {string[]}
 */
export function channelTextSubjects(channel) {
  const fields = CHANNELS[channel]?.text
  if (fields === undefined) return []
  return Object.keys(fields).map(field => SUBJECT_OF_FIELD[field]).filter(subject => subject !== undefined)
}

/**
 * @param {string} channel
 * @returns {string[]}
 */
export function channelFactSubjects(channel) {
  const facts = CHANNELS[channel]?.facts
  if (facts === undefined) return []
  return FACT_SUBJECTS.filter(subject => Object.hasOwn(facts, subject))
}

function pickFields(readers, args, ctx) {
  const out = {}
  for (const [field, read] of Object.entries(readers ?? {})) {
    const value = read(args, ctx)
    if (value !== undefined) out[field] = value
  }
  return out
}

const warnedChannels = new Set()

const SUBJECT_MARK = Symbol('predicate-subject')

export function supportsField(subject, group, field) {
  if (subject?.[SUBJECT_MARK] !== true) return true
  return Object.hasOwn(CHANNELS[subject.channel]?.[group] ?? {}, field)
}

function attachText(subject, readers, args, ctx) {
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

/**
 * @param {string} channel
 * @param {unknown[]} args
 * @param {Function} [warn]
 * @param {unknown} [ctx]
 * @returns {unknown}
 */
export function subjectOf(channel, args, warn, ctx) {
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
    : modelOf(payload, facts.agent, !['llm/stream', 'tools/pre-execute', 'tools/post-execute'].includes(channel))
  const subject = { ...base, ...facts, model, [SUBJECT_MARK]: true, channel, args }
  if (spec.text !== undefined) attachText(subject, spec.text, args, ctx)
  return subject
}

export function agentOf(payload) {
  if (payload === null || typeof payload !== 'object') return undefined
  return payload[SUBJECT_MARK] === true ? payload.agent : payload
}

export function sessionOf(payload) {
  if (payload === null || typeof payload !== 'object') return payload
  if (payload[SUBJECT_MARK] !== true) return payload.session ?? payload
  return payload.session ?? payload.agent?.session
}
