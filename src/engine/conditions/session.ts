import type { Fields, ConditionInput, Predicate } from '../compile/condition-tree.ts'
import { SURFACE_MESSAGE_TYPES, currentEvents, historyEvents } from '../history.mjs'
import { isDelegated, matchesModel, type SessionLike } from '../shared.ts'
import { sessionOf, agentOf, modelOf } from './subject.ts'
import { optionalBoolean } from './values.ts'

export function createSessionStatePredicate(options: Fields = {}) {
  const type = options.type
  if (typeof type !== 'string' || type.length === 0) {
    throw new TypeError('predicates: a session-state predicate needs an event type')
  }
  const present = optionalBoolean(options.present, 'present', false)
  const delegated = optionalBoolean(options.delegated, 'delegated', undefined)
  const view = SURFACE_MESSAGE_TYPES.has(type) ? currentEvents : historyEvents
  const predicate: Predicate = (payload: ConditionInput) => {
    if (delegated !== undefined && isDelegated(sessionOf(payload)) !== delegated) return false
    return view(sessionOf(payload))
      .some((event: { type?: string }) => event?.type === type) === present
  }
  predicate.kind = 'session'
  return predicate
}

export function createScopePredicate(options: Fields = {}) {
  if (options.audience !== undefined && (typeof options.audience !== 'string' || !['main', 'subagent'].includes(options.audience))) throw new TypeError('scope.audience must be main or subagent')
  if (options.modelScope !== undefined && (typeof options.modelScope !== 'string' || !['all', 'pro', 'flash'].includes(options.modelScope))) throw new TypeError('scope.modelScope must be all, pro or flash')
  const predicate: Predicate = (payload: ConditionInput) => {
    const agent = agentOf(payload)
    const session = (payload?.session as SessionLike | undefined) ?? agent?.session
    if (options.audience !== undefined) {
      if (session === undefined) return false
      if ((options.audience === 'subagent') !== isDelegated(session)) return false
    }
    return matchesModel(options.modelScope ?? 'all', modelOf(payload, agent))
  }
  predicate.kind = 'scope'
  return predicate
}
