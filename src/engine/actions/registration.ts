import { actionFailure } from './shared.ts'
import type { Action, BindChannel, Miss } from './shared.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { WarnOnce } from '../shared.ts'
import { record } from '../registry/definitions.ts'
import { MAX_TRACKED_SESSIONS } from '../shared.ts'
import { subjectOf } from '../conditions/subject.ts'
import { INJECTION_CHANNELS } from '../schema.ts'
import { ACTION_KINDS } from './catalog.ts'

export function channelBinder(ctx: Context, kind: string, plugin: string, prepend: boolean): BindChannel {
  const legal = new Set<string>(ACTION_KINDS[kind]!.events)
  return (event, handler, options) => {
    if (!legal.has(event)) {
      throw new TypeError(`${plugin}: action ${kind} must not register on ${JSON.stringify(event)} — legal channel(s): ${[...legal].join(', ')}`)
    }
    return (ctx.on as BindChannel)(event, handler, prepend === true ? { ...options, prepend: true } : options)
  }
}

export function actionSupportsWhen(kind: string) {
  const phase = ACTION_KINDS[kind]?.phase
  return phase === 'before-next' || phase === 'after-next'
}

export function supportsTurnLimit(kind: string) {
  return actionSupportsWhen(kind) && kind !== 'tool-visibility' && kind !== 'instruction-policy'
}

export const NEXT_FREE_CHANNELS = new Set([
  'session/event',
  'agent/inbox/inserted',
  'agent/turn-stopping',
])

export function actionExecutionPoint(action: Pick<Action, 'kind' | 'config'>) {
  if (action.kind === 'inject-text') {
    const layer = action.config?.layer
    const point = layer === undefined ? undefined : INJECTION_CHANNELS[layer]
    if (point === undefined) {
      throw new TypeError(`inject-text layer ${JSON.stringify(layer)} has no single trigger channel — 该层在工具链上不可注入，请改用 tool-gate / append-context 动作`)
    }
    return point
  }
  const { events, phase } = ACTION_KINDS[action.kind]!
  return { channel: events[0]!, phase: phase! }
}

export function createTurnBudget(max?: number) {
  if (max === undefined) return undefined
  const budgets = new Map<unknown, {turn?: number;used: number}>()
  const entryOf = (session: unknown) => {
    if (!record(session) || session.id === undefined) return undefined
    let entry = budgets.get(session.id)
    if (entry === undefined) {
      if (budgets.size >= MAX_TRACKED_SESSIONS) budgets.clear()
      entry = { turn: undefined, used: 0 }
      budgets.set(session.id, entry)
    }
    return entry
  }
  return {
    take(subject: unknown) {
      if (!record(subject)) return true
      const session = subject?.session ?? (record(subject.agent) ? subject.agent.session : undefined)
      const entry = entryOf(session)
      if (entry === undefined) return true
      if (entry.used >= max) return false
      entry.used += 1
      return true
    },
    observe(session: unknown, event: unknown) {
      if (!record(event) || !record(event.data)) return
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

export function withWhen(on: BindChannel, when: ((subject: ReturnType<typeof subjectOf>) => boolean | Promise<boolean>) | undefined, warnOnce: WarnOnce, phase: string | undefined, onMiss: (miss: Miss) => void): BindChannel {
  if (typeof when !== 'function') return on
  return (event, handler, options) => on(event, (...args) => {
    const nextFree = NEXT_FREE_CHANNELS.has(event)
    const payload = nextFree ? args : args.slice(0, -1)
    const pass = () => (nextFree ? undefined : (args.at(-1) as () => unknown)())
    const evaluate = (invoke: () => unknown, fallback: () => unknown) => {
      const decide = (decided: unknown) => {
        if (decided === true) return invoke()
        onMiss?.({ args: payload })
        return fallback()
      }
      const failed = (error: unknown) => {
        warnOnce(`when predicate failed: ${actionFailure(error)}`)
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
        () => (handler as (...input: unknown[]) => unknown)(...payload, () => result), () => result,
      ))
    }
    return evaluate(() => handler(...args), pass)
  }, options)
}
