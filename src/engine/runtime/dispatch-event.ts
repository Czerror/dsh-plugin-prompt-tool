import type { Context } from '@deepseek-ai/cordis'
import type { AssembleContext, PromptPresentation } from '@deepseek-ai/dsh-system-prompt'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { RuleFrame } from '../conditions/evaluation.ts'
import type { DispatchEntry } from '../execution/schedule.ts'
import type { AssemblyFrame } from '../rule-runtime.ts'
import type { WarnOnce } from '../shared.ts'
import { NEXT_FREE_CHANNELS } from '../actions/registration.ts'
import { actionFailure } from '../actions/shared.ts'
import { ruleFrame, actionMatches } from '../conditions/evaluation.ts'
import { resultTextOwners } from '../result-text-owners.ts'

type Replacement = { key: string; text: string }

function matches(entry: DispatchEntry, frame: RuleFrame) {
  if (entry.handler.available?.() === false) return false
  if (actionMatches(entry, frame)) return true
  entry.miss?.(frame)
  return false
}

function beforeNext(entries: DispatchEntry[], payload: unknown[], frame: RuleFrame, next: () => unknown, isActive: () => boolean) {
  const run = (start: number): unknown => {
    const transforms: Array<(value: unknown) => unknown> = []
    const settle = (value: unknown) => transforms.reduceRight<unknown>((result, after) => after(result), value)
    for (let index = start; index < entries.length && isActive(); index++) {
      const entry = entries[index]!
      if (entry.handler.resultTextPlan !== undefined && resultTextOwners.handled.has(payload[0] as ToolExecution)) continue
      if (!matches(entry, frame)) continue
      if (entry.handler.decide) {
        const decision = entry.handler.decide(...payload)
        if (!decision) continue
        if ('stop' in decision) return settle(decision.stop)
        transforms.push(decision.after)
        continue
      }
      let pending: Promise<unknown> | undefined
      const proceed = () => pending ??= Promise.resolve().then(() => run(index + 1))
      return settle(entry.handler(...payload, proceed, frame))
    }
    return settle(next())
  }
  return run(0)
}

function notify(receiver: unknown, entries: DispatchEntry[], payload: unknown[], frame: RuleFrame, isActive: () => boolean) {
  let pending: PromiseLike<unknown> | undefined
  for (const entry of entries) {
    const invoke = () => {
      if (isActive() && matches(entry, frame)) return entry.handler.call(receiver, ...payload, undefined, frame) as PromiseLike<unknown> | undefined
    }
    pending = pending?.then ? pending.then(invoke) : invoke()
  }
  return pending
}

export function dispatchEvent(ctx: Context, point: DispatchEntry['point'], snapshot: () => DispatchEntry[], warnOnce: WarnOnce,
  report: RuleFrame['onOutcome'], isActive: () => boolean, assemblyFrame: AssemblyFrame) {
  const free = NEXT_FREE_CHANNELS.has(point.channel)
  return function (this: unknown, ...args: unknown[]) {
    const entries = snapshot()
    const next = free ? () => undefined : args.at(-1) as () => unknown
    if (!isActive() || !entries.length) return next()
    const payload = free ? args : args.slice(0, -1)
    const assembly = point.channel === 'system-prompt/assemble'
    const openFrame = (request?: unknown) => {
      try {
        if (assembly) return assemblyFrame(payload[1] as AssembleContext, payload[0] as PromptPresentation)
        const input = point.channel === 'agent/request' && (request as { model?: unknown } | undefined)?.model !== undefined
          ? [{ ...payload[0] as object, modelSelection: request }] : payload
        return ruleFrame(point.channel, input, warnOnce, ctx, report)
      } catch (error) {
        warnOnce(`rule engine: frame construction failed on ${point.channel}: ${actionFailure(error)}`)
        return undefined
      }
    }
    if (!free && point.phase === 'after-next') return Promise.resolve(next()).then(async initial => {
      if (!isActive()) return initial
      const frame = openFrame(initial)
      if (!frame) return initial
      const replacements = assembly ? { sections: new WeakMap<object, Replacement>(), contexts: new WeakMap<object, Replacement>() } : undefined
      let result = initial
      for (const entry of entries) {
        if (!isActive()) break
        if (!matches(entry, frame)) continue
        result = await entry.handler(...payload, () => result, frame, replacements, entry.observe)
      }
      return result
    })
    const frame = openFrame()
    if (!frame) return next()
    if (free) return notify(this, entries, payload, frame, isActive)
    return beforeNext(entries, payload, frame, next, isActive)
  }
}
