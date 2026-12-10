import { SURFACE_MESSAGE_TYPES, currentEvents, historyEvents } from '../history.mjs'
import { isDelegated } from '../shared.mjs'
import { sessionOf } from './subject.mjs'
import { optionalBoolean } from './values.mjs'

export function createSessionStatePredicate(options = {}) {
  const type = options.type
  if (typeof type !== 'string' || type.length === 0) {
    throw new TypeError('predicates: a session-state predicate needs an event type')
  }
  const present = optionalBoolean(options.present, 'present', false)
  const delegated = optionalBoolean(options.delegated, 'delegated', undefined)
  const view = SURFACE_MESSAGE_TYPES.has(type) ? currentEvents : historyEvents
  const predicate = (payload) => {
    if (delegated !== undefined && isDelegated(sessionOf(payload)) !== delegated) return false
    return view(sessionOf(payload))
      .some((event) => event?.type === type) === present
  }
  predicate.kind = 'session'
  return predicate
}
