import type { Fields, ConditionInput, Predicate } from '../compile/condition-tree.ts'
import { agentOf, sessionOf, modelOf, supportsField } from './subject.ts'
import { SUBJECT_FIELDS } from '../condition-facts.ts'

export const UNAVAILABLE = Symbol('condition-input-unavailable')

export function conditionInputAvailable(kind: string, options: Fields, payload: ConditionInput | string) {
  const agent = agentOf(payload)
  const session = sessionOf(payload)
  if (['phase', 'count', 'session', 'anchor'].includes(kind)) {
    return session != null && typeof session.snapshotEvents === 'function' && (kind !== 'phase' || agent?.session != null)
  }
  if (kind === 'preset') return agent?.ctx != null
  if (kind === 'names') {
    if (!supportsField(payload, 'facts', 'name')) return false
    const name = typeof payload === 'string' ? payload : payload?.name
    return typeof name === 'string' && name.length > 0
  }
  if (kind === 'source') return typeof payload !== 'string' && supportsField(payload, 'facts', 'source') && payload?.source !== null && typeof payload?.source === 'object' && !Array.isArray(payload.source)
  if (kind === 'text') {
    if (typeof payload === 'string') return true
    const field = typeof options.subject === 'string' && Object.hasOwn(SUBJECT_FIELDS, options.subject) ? SUBJECT_FIELDS[options.subject] : undefined
    if (field === undefined || !supportsField(payload, 'text', field) || typeof payload?.[field] !== 'string') return false
    if (Array.isArray(payload.args)) {
      if (options.subject === 'toolArgs') return payload.args[0] != null && Object.hasOwn(payload.args[0], 'arguments')
      if (options.subject === 'toolResult' && payload.channel === 'tools/ptc-dispatch-log') {
        const dispatch = payload.args[0]
        return dispatch != null && 'content' in dispatch && Array.isArray(dispatch.content)
      }
      if (options.subject === 'toolResult') return payload.args.length > 1 && payload.args[1] !== undefined
      if (options.subject === 'userMessage' && payload.channel === 'agent/pre-step') return Array.isArray(payload.args[0]?.messages)
      if (options.subject === 'userMessage' && payload.channel === 'agent/inbox/inserted') return payload.args[0]?.message != null
      if (options.subject === 'assistantText') return typeof session?.snapshotEvents === 'function'
      if (options.subject === 'subagentInfo') return payload.args[0] != null
    }
    return true
  }
  if (kind === 'scope') {
    if (options.audience !== undefined && session == null) return false
    const model = modelOf(payload, agent)
    if (options.modelScope !== undefined && options.modelScope !== 'all' && (typeof model !== 'string' || model.length === 0)) return false
  }
  return true
}

export function withAvailableInput(kind: string, options: Fields, predicate: Predicate) {
  const wrapped: Predicate = (payload: ConditionInput) => conditionInputAvailable(kind, options, payload) ? predicate(payload) : UNAVAILABLE
  wrapped.kind = predicate.kind
  if (typeof predicate.observe === 'function') wrapped.observe = (session, event) => predicate.observe!(session, event)
  return wrapped
}
