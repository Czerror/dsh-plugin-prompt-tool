/**
 * 官方 Cordis（`node_modules/@deepseek-ai/cordis/src/events.ts`）**没有数字排序**：
 *   - `register()` 只做 `options.prepend ? 'unshift' : 'push'`；
 *   - `waterfall()` 用 `cbs.shift()` 从链首取，所以 unshift 的监听器最先执行（最外层），
 *     而**多个 prepend 之间后注册的更靠前**；不调用 `next()` 的监听器会否决其后整条链。
 */

export const WATERFALL_POSITIONS = new Set(['default', 'outermost'])

interface ObserverTrigger {
  id: string
  when?: { observe?(session: unknown, event: unknown): void }
}

export function wireTriggerObservers(ctx: { on(name: 'session/event', observer: (session: unknown, event: unknown) => void): () => void },
  triggers: ObserverTrigger[], { plugin, warnOnce }: { plugin?: string; warnOnce?: (message: string) => void } = {}) {
  const warn = typeof warnOnce === 'function' ? warnOnce : () => {}
  const observers = triggers.filter((trigger) => typeof trigger.when?.observe === 'function')
  if (observers.length === 0) return undefined
  return ctx.on('session/event', (session, event) => {
    for (const trigger of observers) {
      try {
        trigger.when!.observe!(session, event)
      } catch (error) {
        warn(`${plugin}: trigger ${trigger.id} observe failed: ${String(error instanceof Error ? error.message : error)}`)
      }
    }
  })
}
