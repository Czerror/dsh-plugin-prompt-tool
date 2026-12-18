import type { Fields, ConditionInput, Predicate, ObservedEvent, ObservedSession } from '../compile/condition-tree.ts'
import { extractText, isDelegated } from '../shared.ts'
import { SURFACE_MESSAGE_TYPES, historyEvents, viewRestricted } from '../history.ts'
import { isSuccessfulCompactionEnd } from '../compaction-epoch.ts'
import { sessionOf } from './subject.ts'
import { boundOf, optionalBoolean } from './values.ts'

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

const TURN_EVENT = 'turn/start'

export function createCountPredicate(options: Fields = {}) {
  const signal = typeof options.of === 'string' && Object.hasOwn(COUNT_SIGNALS, options.of) ? COUNT_SIGNALS[options.of as keyof typeof COUNT_SIGNALS] : undefined
  if (signal === undefined) {
    throw new TypeError(`predicates: count of must be one of ${Object.keys(COUNT_SIGNALS).join(', ')}`)
  }
  const per = options.per ?? COUNT_DEFAULTS.per
  if (typeof per !== 'string' || !COUNT_OPTIONS.per.includes(per)) {
    throw new TypeError('predicates: count per must be "session" or "turn"')
  }
  const min = boundOf(options.min, 'min')
  const max = boundOf(options.max, 'max')
  const every = options.every === undefined
    ? undefined
    : typeof options.every === 'number' && Number.isSafeInteger(options.every) && options.every > 0
      ? options.every
      : (() => { throw new TypeError('predicates: count every must be a positive integer') })()
  if (min === undefined && max === undefined && every === undefined) {
    throw new TypeError('predicates: a count predicate needs min, max or every')
  }
  const includeCurrent = optionalBoolean(options.includeCurrent, 'includeCurrent', false)
  const delegated = optionalBoolean(options.delegated, 'delegated', undefined)
  interface Counter { total: number; lastTurn?: number; generation?: number }
  const state = new WeakMap<ObservedSession, Counter>()
  const message = SURFACE_MESSAGE_TYPES.has(signal.type)
  const generationOf = (session?: ObservedSession) => message ? session?.surface?.replaceGeneration : undefined
  const measure = (event: ObservedEvent) => (signal.measure === 'chars' ? extractText(event.data).length : 1)
  const applyEvent = (entry: Counter, event: ObservedEvent) => {
    const type = event.type
    if (type !== signal.type && (per !== 'turn' || type !== TURN_EVENT)) return
    if (per === 'turn') {
      const turn = event.data?.turn ?? (type === 'user/message' ? entry.lastTurn : undefined)
      if (turn === undefined || !Number.isFinite(turn)) return
      if (entry.lastTurn !== undefined && turn < entry.lastTurn) return
      if (turn !== entry.lastTurn) {
        entry.lastTurn = turn
        entry.total = 0
      }
    }
    if (type === signal.type) entry.total += measure(event)
  }
  const rebuild = (session?: ObservedSession) => {
    const entry: Counter = { total: 0, generation: generationOf(session) }
    const events = historyEvents(session)
    const start = per === 'turn' ? events.findLastIndex(event => event.type === TURN_EVENT) : -1
    const seen = new Set<number>()
    const replay = (index: number) => {
      const event = events[index]!
      if (event.seq !== undefined) {
        if (seen.has(event.seq)) return
        seen.add(event.seq)
      }
      applyEvent(entry, event)
    }
    if (message && viewRestricted(session, events)) {
      if (start >= 0) replay(start)
      for (const seq of session.surface.nodes) if (seq > start) replay(seq)
    } else {
      for (let index = Math.max(0, start); index < events.length; index++) replay(index)
    }
    return entry
  }
  const entryOf = (session?: ObservedSession) => {
    if (session?.id === undefined) return rebuild(session)
    const known = state.get(session)
    if (known !== undefined && known.generation === generationOf(session)) return known
    const entry = rebuild(session)
    state.set(session, entry)
    return entry
  }
  const predicate: Predicate = (payload: ConditionInput) => {
    if (delegated !== undefined && isDelegated(sessionOf(payload)) !== delegated) return false
    const count = entryOf(sessionOf(payload)).total + (includeCurrent ? 1 : 0)
    if (every !== undefined && (count === 0 || count % every !== 0)) return false
    return (min === undefined || count >= min) && (max === undefined || count <= max)
  }
  predicate.kind = 'count'
  predicate.observe = (session, event) => {
    if (session?.id === undefined) return
    const entry = state.get(session)
    if (entry === undefined) return
    if (message && isSuccessfulCompactionEnd(event)) { state.delete(session); return }
    applyEvent(entry, event)
  }
  return predicate
}
