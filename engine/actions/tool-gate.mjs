import { interceptAsync } from '#rule-engine/execution/waterfall'
import { labelOf } from './shared.mjs'

export function prepareToolGate(action, plugin) {
  const label = labelOf(action)
  const decision = action.decision ?? 'allow'
  if (!['allow', 'deny', 'ask'].includes(decision)) {
    throw new TypeError(`${plugin}: ${label}.decision must be one of allow, deny, ask`)
  }
  if (action.reason !== undefined && typeof action.reason !== 'string') {
    throw new TypeError(`${plugin}: ${label}.reason must be a string`)
  }
  return (_ctx, { warnOnce, on, collect, take }) => collect(on('tools/pre-execute', interceptAsync(exec => {
    if (decision === 'allow') return
    try {
      if (!take(exec)) return
      const stop = decision === 'deny'
        ? { kind: 'deny', reason: String(action.reason || `${label}: denied by action`) }
        : { kind: 'ask' }
      return { stop }
    } catch (error) {
      warnOnce(`${plugin}: tool-gate action ${label} failed: ${String(error?.message ?? error)}`)
    }
  })))
}
