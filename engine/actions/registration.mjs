import { MAX_TRACKED_SESSIONS } from '../shared.mjs'
import { subjectOf } from '../conditions/subject.mjs'
import { INJECTION_CHANNELS } from '../schema.mjs'
import { ACTION_KINDS } from './catalog.mjs'

export function channelBinder(ctx, kind, plugin, prepend) {
  const legal = new Set(ACTION_KINDS[kind].events)
  return (event, handler, options) => {
    if (!legal.has(event)) {
      throw new TypeError(`${plugin}: action ${kind} must not register on ${JSON.stringify(event)} — legal channel(s): ${[...legal].join(', ')}`)
    }
    return ctx.on(event, handler, prepend === true ? { ...options, prepend: true } : options)
  }
}

export function actionSupportsWhen(kind) {
  const phase = ACTION_KINDS[kind]?.phase
  return phase === 'before-next' || phase === 'after-next'
}

export const NEXT_FREE_CHANNELS = new Set([
  'session/event',
  'agent/inbox/inserted',
  'agent/turn-stopping',
])

export function actionExecutionPoint(action) {
  if (action.kind === 'inject-text') {
    const layer = action.config?.layer
    const point = INJECTION_CHANNELS[layer]
    if (point === undefined) {
      throw new TypeError(`inject-text layer ${JSON.stringify(layer)} has no single trigger channel — 该层在工具链上不可注入，请改用 tool-gate / append-context 动作`)
    }
    return point
  }
  const { events, phase } = ACTION_KINDS[action.kind]
  return { channel: events[0], phase }
}

/** @returns {{take: (subject: unknown) => boolean, observe: Function}|undefined} */
export function createTurnBudget(max) {
  if (max === undefined) return undefined
  const budgets = new Map()
  const entryOf = (session) => {
    if (session?.id === undefined) return undefined
    let entry = budgets.get(session.id)
    if (entry === undefined) {
      if (budgets.size >= MAX_TRACKED_SESSIONS) budgets.clear()
      entry = { turn: undefined, used: 0 }
      budgets.set(session.id, entry)
    }
    return entry
  }
  return {
    take(subject) {
      const session = subject?.session ?? subject?.agent?.session
      const entry = entryOf(session)
      if (entry === undefined) return true
      if (entry.used >= max) return false
      entry.used += 1
      return true
    },
    observe(session, event) {
      const turn = event?.data?.turn
      if (typeof turn !== 'number' || !Number.isFinite(turn)) return
      const entry = entryOf(session)
      if (entry === undefined) return
      if (entry.turn === undefined || turn > entry.turn) {
        entry.turn = turn
        entry.used = 0
      }
    },
  }
}

export function withWhen(on, when, warnOnce, phase, onMiss) {
  if (typeof when !== 'function') return on
  return (event, handler, options) => on(event, (...args) => {
    const nextFree = NEXT_FREE_CHANNELS.has(event)
    const payload = nextFree ? args : args.slice(0, -1)
    const pass = () => (nextFree ? undefined : args[args.length - 1]())
    const evaluate = (invoke, fallback) => {
      const decide = (decided) => {
        if (decided === true) return invoke()
        onMiss?.({ args: payload })
        return fallback()
      }
      const failed = (error) => {
        warnOnce(`when predicate failed: ${String(error?.message ?? error)}`)
        return fallback()
      }
      let decided
      try {
        decided = when(subjectOf(event, payload, warnOnce))
      } catch (error) {
        return failed(error)
      }
      return decided !== null && typeof decided === 'object' && typeof decided.then === 'function'
        ? decided.then(decide, failed)
        : decide(decided)
    }
    if (!nextFree && phase === 'after-next') {
      return Promise.resolve(pass()).then((result) => evaluate(
        () => handler(...payload, () => result), () => result,
      ))
    }
    return evaluate(() => handler(...args), pass)
  }, options)
}
