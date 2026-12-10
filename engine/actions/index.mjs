import { createWarnOnce, keepDisposer } from '../shared.mjs'
import { labelOf } from './shared.mjs'
import { ACTION_KINDS } from './catalog.mjs'
import { actionSupportsWhen, actionExecutionPoint, createTurnBudget, withWhen, channelBinder } from './registration.mjs'
import { prepareInjectText } from './inject-text.mjs'
import { prepareAssembly } from './assembly.mjs'
import { prepareToolGate } from './tool-gate.mjs'
import { prepareToolResult } from './tool-result.mjs'
import { prepareAppendContext } from './append-context.mjs'
import { prepareRequestParams } from './request-params.mjs'
import { prepareStreamOutput } from './stream-output.mjs'
import { prepareRequestRetry } from './request-retry.mjs'
import { prepareInboxPrepend } from './inbox-prepend.mjs'
import { preparePreStepFilter } from './pre-step-filter.mjs'
import { prepareInstructionPolicy } from './instruction-policy.mjs'
import { prepareToolVisibility } from './tool-visibility.mjs'
import { validatePersonaAction } from './persona.mjs'
import { validateSubagentParams } from '../subagent-params.mjs'
import { validateHostControl } from '../host-control-catalog.mjs'
export { ACTION_KINDS, ACTION_DEGRADE } from './catalog.mjs'
export { actionSupportsWhen, actionExecutionPoint } from './registration.mjs'
const DEFAULT_PLUGIN = 'prompt-actions'

const PREPARERS = {
  'inject-text': prepareInjectText,
  assembly: prepareAssembly,
  'tool-gate': prepareToolGate,
  'tool-result': prepareToolResult,
  'append-context': prepareAppendContext,
  'request-params': prepareRequestParams,
  'stream-output': prepareStreamOutput,
  'request-retry': prepareRequestRetry,
  'inbox-prepend': prepareInboxPrepend,
  'pre-step-filter': preparePreStepFilter,
  'instruction-policy': prepareInstructionPolicy,
  'tool-visibility': prepareToolVisibility,
}

export function validateActionOptions(action, options = {}) {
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

export function prepareAction(action, options = {}) {
  const { kind, plugin } = validateActionOptions(action, options)
  if (kind === 'persona') {
    validatePersonaAction(action)
    return () => { throw new TypeError('persona requires createRuleRuntime.prepareAssembly') }
  }
  if (kind === 'subagent-params') {
    validateSubagentParams(action)
    return () => { throw new TypeError('subagent-params requires createRuleRuntime.prepareAssembly') }
  }
  if (kind === 'host-control') {
    validateHostControl(action)
    return () => { throw new TypeError('host-control requires createRuleRuntime.prepareAssembly') }
  }
  const max = action?.maxPerTurn
  const bind = PREPARERS[kind](action, plugin, options.promptConfigOptions, options.sectionOwner)
  const phase = actionSupportsWhen(kind) ? actionExecutionPoint(action).phase : undefined
  return (ctx) => {
    const warnOnce = options.warnOnce ?? createWarnOnce(ctx, plugin)
    const budget = createTurnBudget(max)
    const disposers = []
    const collect = (disposer) => { if (typeof disposer === 'function') disposers.push(disposer) }
    const missHandlers = []
    const onMiss = (callback) => { if (typeof callback === 'function') missHandlers.push(callback) }
    const missAll = (...args) => { for (const callback of missHandlers) { try { callback(...args) } catch {} } }
    const on = withWhen(options.on ?? channelBinder(ctx, kind, plugin, options.prepend === true), options.when, warnOnce, phase, missAll)
    const take = (subject) => budget?.take(subject) ?? true
    const dispose = () => {
      for (const release of disposers.splice(0)) {
        try {
          release()
        } catch {
        }
      }
    }
    try {
      if (budget !== undefined) collect(ctx.on('session/event', (session, event) => budget.observe(session, event)))
      bind?.(ctx, { warnOnce, on, collect, take, onMiss, standalone: options.on === undefined, agent: options.agent })
      keepDisposer(ctx, dispose, `${plugin}: action ${labelOf(action)}`)
    } catch (error) { dispose(); throw error }
    dispose.miss = missHandlers.length === 0 ? undefined : missAll
    return dispose
  }
}

export function registerAction(ctx, action, options = {}) {
  return prepareAction(action, options)(ctx)
}
