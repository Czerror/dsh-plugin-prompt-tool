import type { PreToolDecision } from '@deepseek-ai/dsh-tools'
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
  const reason = action.reason
  return (_ctx, { warnOnce, on, collect, take }) => collect(on('tools/pre-execute', interceptAsync<[unknown], PreToolDecision>(exec => {
    if (decision === 'allow') return
    try {
      if (!take(exec)) return
      if (decision === 'deny') return { stop: { kind: 'deny', reason: String(action.reason || `${label}: denied by action`) } }
      return { after: async (next): Promise<PreToolDecision> => {
        const result = await next
        return result.kind === 'allow' ? { kind: 'ask', reason } : result
      } }
    } catch (error) {
      warnOnce(`${plugin}: tool-gate action ${label} failed: ${actionFailure(error)}`)
    }
  })))
}
