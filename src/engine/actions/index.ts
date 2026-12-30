import type { Action, BindChannel, Miss, PromptConfigCompileOptions } from './shared.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { WarnOnce } from '../shared.ts'
import { createWarnOnce, keepDisposer } from '../shared.ts'
import { labelOf } from './shared.ts'
import { eventLimit } from './runtime-event.ts'
import { ACTION_KINDS, ACTIONS } from './catalog.ts'
import { actionSupportsWhen, actionExecutionPoint, createTurnBudget, withWhen, channelBinder, supportsTurnLimit } from './registration.ts'

interface ActionOptions {
  plugin?: string
  agent?: Agent
  on?: BindChannel
  when?: Parameters<typeof withWhen>[1]
  prepend?: boolean
  budget?: Pick<NonNullable<ReturnType<typeof createTurnBudget>>, 'take'>
  promptConfigOptions?: PromptConfigCompileOptions
  sectionOwner?: string[]
  warnOnce?: WarnOnce
}
export { ACTION_KINDS, ACTION_DEGRADE } from './catalog.ts'
export { actionSupportsWhen, actionExecutionPoint } from './registration.ts'
const DEFAULT_PLUGIN = 'prompt-actions'

export function validateActionOptions(action: Action, options: ActionOptions = {}) {
  const kind = action?.kind
  const plugin = typeof options.plugin === 'string' && options.plugin.length > 0 ? options.plugin : DEFAULT_PLUGIN
  if (!Object.hasOwn(ACTION_KINDS, kind)) {
    throw new TypeError(`${plugin}: unknown action kind ${JSON.stringify(kind)} — known kinds: ${Object.keys(ACTION_KINDS).join(', ')}`)
  }
  if (!actionSupportsWhen(kind) && (options.when !== undefined || options.prepend === true)) {
    const feature = options.when !== undefined ? 'a when predicate' : 'prepend'
    throw new TypeError(`${plugin}: action ${kind} does not support ${feature} — 它不经 on(...) 注册（inject-text 注册层、guard 注册 agent scope 的最终拒绝）`)
  }
  if (!actionSupportsWhen(kind) && action?.maxPerTurn !== undefined) {
    throw new TypeError(`${plugin}: action ${kind} does not support maxPerTurn — 它不经 on(...) 注册`)
  }
  const max = action?.maxPerTurn
  if (max !== undefined && (!Number.isSafeInteger(max) || max <= 0)) {
    throw new TypeError(`${labelOf(action)}.maxPerTurn must be a positive integer`)
  }
  return { kind, plugin }
}

export function prepareAction(action: Action, options: ActionOptions = {}) {
  const { kind, plugin } = validateActionOptions(action, options)
  const descriptor = ACTIONS[kind]!
  if (descriptor.validate) {
    descriptor.validate(action)
    return () => { throw new TypeError(`${kind} requires createRuleRuntime.prepareAssembly`) }
  }
  const max = supportsTurnLimit(kind) ? eventLimit(action) : undefined
  const bind = descriptor.prepare(action, plugin, options.promptConfigOptions, options.sectionOwner)
  const phase = actionSupportsWhen(kind) ? actionExecutionPoint(action).phase : undefined
  return (ctx: Context) => {
    const warnOnce = options.warnOnce ?? createWarnOnce(ctx, plugin)
    if (action.maxPerTurn !== undefined && max === undefined) {
      warnOnce(`${plugin}: ${kind} 动作 ${labelOf(action)} 不适用 maxPerTurn，已忽略该字段，策略在整轮内持续生效`)
    }
    const standaloneBudget = options.budget === undefined ? createTurnBudget(max) : undefined
    const budget = options.budget ?? standaloneBudget
    const disposers: Array<() => void> = []
    const collect = (disposer: unknown) => { if (typeof disposer === 'function') disposers.push(disposer as () => void) }
    const missHandlers: Array<(frame: Miss) => void> = []
    const onMiss = (callback: (frame: Miss) => void) => { if (typeof callback === 'function') missHandlers.push(callback) }
    const missAll = (...args: [Miss]) => { for (const callback of missHandlers) { try { callback(...args) } catch {} } }
    const on = withWhen(options.on ?? channelBinder(ctx, kind, plugin, options.prepend === true, options.agent), options.when, warnOnce, phase, missAll)
    const take = (subject: unknown) => budget?.take(subject) ?? true
    const dispose = () => {
      for (const release of disposers.splice(0)) {
        try {
          release()
        } catch {
        }
      }
    }
    try {
      if (standaloneBudget !== undefined) collect(ctx.on('session/event', (session, event) => standaloneBudget.observe(session, event)))
      bind?.(ctx, { warnOnce, on, collect, take, onMiss, standalone: options.on === undefined, agent: options.agent })
      if (options.on === undefined) keepDisposer(ctx, dispose, `${plugin}: action ${labelOf(action)}`)
    } catch (error) { dispose(); throw error }
    dispose.miss = missHandlers.length === 0 ? undefined : missAll
    return dispose
  }
}

export function registerAction(ctx: Context, action: Action, options: ActionOptions = {}) {
  return prepareAction(action, options)(ctx)
}
