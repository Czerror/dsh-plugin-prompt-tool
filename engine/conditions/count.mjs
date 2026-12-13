import { MAX_TRACKED_SESSIONS, extractText, isDelegated } from '../shared.mjs'
import { SURFACE_MESSAGE_TYPES, currentEvents, historyEvents, viewRestricted } from '../history.mjs'
import { isSuccessfulCompactionEnd } from '../compaction-epoch.mjs'
import { sessionOf } from './subject.mjs'
import { boundOf, optionalBoolean } from './values.mjs'

const COUNT_SIGNALS = {
  'tool-call': { type: 'tool/call', measure: 'count' },
  'tool-result': { type: 'tool/result', measure: 'count' },
  'assistant-message': { type: 'assistant/message', measure: 'count' },
  'assistant-chars': { type: 'assistant/message', measure: 'chars' },
  'user-message': { type: 'user/message', measure: 'count' },
  turn: { type: 'turn/start', measure: 'count' },
}

export const COUNT_DEFAULTS = Object.freeze({ per: 'session' })
export const COUNT_OPTIONS = Object.freeze({ per: ['session', 'turn'], of: Object.keys(COUNT_SIGNALS) })

const MAX_TRACKED_TURNS = 8

const TURN_EVENT = 'turn/start'

/**
 * @param {object} options
 * @param {'tool-call'|'tool-result'|'assistant-message'|'assistant-chars'|'user-message'|'turn'} options.of
 * @param {'session'|'turn'} [options.per]
 * @param {number} [options.min]
 * @param {number} [options.max]
 * @returns {((payload: unknown) => boolean) & { kind: string, observe: Function }}
 */
export function createCountPredicate(options = {}) {
  const signal = Object.hasOwn(COUNT_SIGNALS, options.of) ? COUNT_SIGNALS[options.of] : undefined
  if (signal === undefined) {
    throw new TypeError(`predicates: count of must be one of ${Object.keys(COUNT_SIGNALS).join(', ')}`)
  }
  const per = options.per ?? COUNT_DEFAULTS.per
  if (!COUNT_OPTIONS.per.includes(per)) {
    throw new TypeError('predicates: count per must be "session" or "turn"')
  }
  const min = boundOf(options.min, 'min')
  const max = boundOf(options.max, 'max')
  const every = options.every === undefined
    ? undefined
    : Number.isSafeInteger(options.every) && options.every > 0
      ? options.every
      : (() => { throw new TypeError('predicates: count every must be a positive integer') })()
  if (min === undefined && max === undefined && every === undefined) {
    throw new TypeError('predicates: a count predicate needs min, max or every')
  }
  const includeCurrent = optionalBoolean(options.includeCurrent, 'includeCurrent', false)
  const delegated = optionalBoolean(options.delegated, 'delegated', undefined)
  const state = new Map()
  const fresh = (generation) => ({ total: 0, turns: new Map(), lastTurn: undefined, generation })
  const generationOf = (session) => session?.surface?.replaceGeneration
  const view = SURFACE_MESSAGE_TYPES.has(signal.type) ? currentEvents : historyEvents
  const measure = (event) => (signal.measure === 'chars' ? extractText(event.data).length : 1)
  const trackTurn = (entry, turn) => {
    if (!entry.turns.has(turn)) {
      if (entry.turns.size >= MAX_TRACKED_TURNS) {
        const oldest = [...entry.turns.keys()]
          .sort((left, right) => left - right)
          .slice(0, entry.turns.size - MAX_TRACKED_TURNS + 1)
        for (const key of oldest) entry.turns.delete(key)
      }
      entry.turns.set(turn, 0)
    }
    if (entry.lastTurn === undefined || turn > entry.lastTurn) entry.lastTurn = turn
  }
  const applyEvent = (entry, event) => {
    const type = event?.type
    const turn = event?.data?.turn
    const tagged = typeof turn === 'number' && Number.isFinite(turn)
    if (per === 'turn' && tagged && (type === TURN_EVENT || type === signal.type)) trackTurn(entry, turn)
    if (type !== signal.type) return entry
    const amount = measure(event)
    if (per === 'session') {
      entry.total += amount
      return entry
    }
    if (!tagged) return entry
    entry.turns.set(turn, (entry.turns.get(turn) ?? 0) + amount)
    return entry
  }
  const countOf = (entry) => (per === 'session'
    ? entry.total
    : (entry.lastTurn === undefined ? 0 : entry.turns.get(entry.lastTurn) ?? 0))
  const rebuild = (session) => {
    const entry = fresh(generationOf(session))
    const seen = new Set()
    for (const event of view(session)) {
      if (event?.seq !== undefined) {
        if (seen.has(event.seq)) continue
        seen.add(event.seq)
      }
      applyEvent(entry, event)
    }
    return entry
  }
  const entryOf = (session) => {
    if (session?.id === undefined) return rebuild(session)
    const known = state.get(session.id)
    if (known !== undefined && known.generation === generationOf(session)) return known
    const entry = rebuild(session)
    if (state.size >= MAX_TRACKED_SESSIONS) state.clear()
    state.set(session.id, entry)
    return entry
  }
  const predicate = (payload) => {
    if (delegated !== undefined && isDelegated(sessionOf(payload)) !== delegated) return false
    const count = countOf(entryOf(sessionOf(payload))) + (includeCurrent ? 1 : 0)
    if (every !== undefined && (count === 0 || count % every !== 0)) return false
    return (min === undefined || count >= min) && (max === undefined || count <= max)
  }
  predicate.kind = 'count'
  predicate.observe = (session, event) => {
    if (session?.id === undefined) return
    const entry = state.get(session.id)
    if (entry === undefined) return
    const flagged = SURFACE_MESSAGE_TYPES.has(signal.type)
    if (flagged && isSuccessfulCompactionEnd(event)) { state.delete(session.id); return }
    const type = event?.type
    if (type !== signal.type && (per !== 'turn' || type !== TURN_EVENT)) return
    if (flagged && type === TURN_EVENT && viewRestricted(session)) return
    applyEvent(entry, event)
  }
  return predicate
}
