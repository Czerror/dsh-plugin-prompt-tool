import { actionFailure } from './shared.ts'
import type { Action, BindChannel, Handler, Miss } from './shared.ts'
import type { Context, Events } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import type { WarnOnce } from '../shared.ts'
import { subjectOf } from '../conditions/subject.ts'
import { injectionPoint } from '../../internal/injection-point.ts'
import { ACTION_KINDS } from './catalog.ts'

export function stateLossListener(ctx: Context, agent: Agent | undefined, listener: Handler<'ptc-runtime/state-lost'>): Events['ptc-runtime/state-lost'] {
  // 宿主广播丢失事件，必须在条件求值和命中诊断前核对对象身份。
  const owner = agent ?? scopeOf(ctx)
  return loss => { if (owner && loss.owner === owner) listener(loss) }
}

export function channelBinder(ctx: Context, kind: string, plugin: string, prepend: boolean, agent?: Agent): BindChannel {
  const legal = new Set<string>(ACTION_KINDS[kind]!.events)
  return (event, handler, options) => {
    if (!legal.has(event)) {
      throw new TypeError(`${plugin}: action ${kind} must not register on ${JSON.stringify(event)} — legal channel(s): ${[...legal].join(', ')}`)
    }
    const placement = prepend ? { ...options, prepend } : options
    if (event === 'ptc-runtime/state-lost') {
      return ctx.on('ptc-runtime/state-lost', stateLossListener(ctx, agent, handler as Handler<'ptc-runtime/state-lost'>), placement)
    }
    return (ctx.on as BindChannel)(event, handler, placement)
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
  'subagent/start',
  'subagent/end',
  'tools/result',
  'ptc-runtime/state-lost',
])

export function actionExecutionPoint(action: Pick<Action, 'kind' | 'config'>) {
  if (action.kind === 'inject-text') return injectionPoint(action.config?.layer)
  const { events, phase } = ACTION_KINDS[action.kind]!
  return { channel: events[0]!, phase: phase! }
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
