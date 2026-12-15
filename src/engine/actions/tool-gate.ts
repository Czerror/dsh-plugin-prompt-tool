import type { Action, BindAction } from './shared.ts'
import { interceptAsync } from '../execution/waterfall.ts'
import { actionFailure, labelOf } from './shared.ts'

export function prepareToolGate(action: Action, plugin: string): BindAction | undefined {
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
      warnOnce(`${plugin}: tool-gate action ${label} failed: ${actionFailure(error)}`)
    }
  })))
}
