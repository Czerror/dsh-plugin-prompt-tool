import { ruleFrame, actionMatches } from '../conditions/evaluation.mjs'
import { resultTextOwners } from '../result-text-owners.mjs'

const notifications = new Set(['agent/inbox/inserted', 'agent/turn-stopping', 'subagent/start', 'subagent/end'])

function matches(entry, frame) {
  if (entry.handler.available?.() === false) return false
  if (actionMatches(entry, frame)) return true
  entry.miss?.(frame)
  return false
}

function beforeNext(entries, payload, frame, next, isActive) {
  const run = start => {
    const transforms = []
    const settle = value => transforms.reduceRight((result, after) => after(result), value)
    for (let index = start; index < entries.length && isActive(); index++) {
      const entry = entries[index]
      if (entry.handler.resultTextPlan !== undefined && resultTextOwners.handled.has(payload[0])) continue
      if (!matches(entry, frame)) continue
      if (entry.handler.decide) {
        const decision = entry.handler.decide(...payload)
        if (!decision) continue
        if ('stop' in decision) return settle(decision.stop)
        transforms.push(decision.after)
        continue
      }
      let pending
      const proceed = () => pending ??= Promise.resolve().then(() => run(index + 1))
      return settle(entry.handler(...payload, proceed, frame))
    }
    return settle(next())
  }
  return run(0)
}

function notify(entries, payload, frame, isActive) {
  let pending
  for (const entry of entries) {
    const invoke = () => {
      if (isActive() && matches(entry, frame)) return entry.handler(...payload, undefined, frame)
    }
    pending = pending?.then ? pending.then(invoke) : invoke()
  }
  return pending
}

export function dispatchEvent(ctx, point, snapshot, warnOnce, report, isActive, assemblyFrame) {
  const free = notifications.has(point.channel)
  return (...args) => {
    const entries = snapshot()
    const next = free ? () => undefined : args.at(-1)
    if (!isActive() || !entries.length) return next()
    const payload = free ? args : args.slice(0, -1)
    const assembly = point.channel === 'system-prompt/assemble'
    const openFrame = request => {
      try {
        if (assembly) return assemblyFrame(payload[1], payload[0])
        const input = point.channel === 'agent/request' && request?.model !== undefined
          ? [{ ...payload[0], modelSelection: request }] : payload
        return ruleFrame(point.channel, input, warnOnce, ctx, report)
      } catch (error) {
        warnOnce(`rule engine: frame construction failed on ${point.channel}: ${String(error?.message ?? error)}`)
        return undefined
      }
    }
    if (!free && point.phase === 'after-next') return Promise.resolve(next()).then(async initial => {
      if (!isActive()) return initial
      const frame = openFrame(initial)
      if (!frame) return initial
      const replacements = assembly ? { sections: new WeakMap(), contexts: new WeakMap() } : undefined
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
    if (free) return notify(entries, payload, frame, isActive)
    return beforeNext(entries, payload, frame, next, isActive)
  }
}
