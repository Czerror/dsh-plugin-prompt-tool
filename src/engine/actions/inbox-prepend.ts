import type { Action, BindAction } from './shared.ts'
import { actionFailure, labelOf, requireString } from './shared.ts'
import { pluginMessage } from '../layers.ts'
import { isPluginKind } from '../delivery.ts'

export function prepareInboxPrepend(action: Action, plugin: string): BindAction | undefined {
  const label = labelOf(action)
  const target = action.target ?? 'next-turn'
  if (target !== 'next-turn' && target !== 'next-step') {
    throw new TypeError(`${plugin}: ${label}.target must be "next-turn" or "next-step"`)
  }
  const text = requireString(action.text, `${label}.text`, plugin)
  if (text.length === 0) return
  return (_ctx, { warnOnce, on, collect, take, ruleNotice }) => collect(on('agent/inbox/inserted', ({ agent, message } = {}) => {
    try {
      if (agent?.session === undefined) return
      if (typeof agent?.inbox?.prepend !== 'function') return
      if (isPluginKind(message?.source?.kind)) return
      if (typeof action.match === 'function' && action.match(agent, message) !== true) return
      if (!take({ agent })) return
      agent.inbox.prepend(target, pluginMessage(`action-${label}`, text, ruleNotice?.summary || '上下文提示', ruleNotice?.source))
    } catch (error) {
      warnOnce(`${plugin}: inbox-prepend action ${label} failed: ${actionFailure(error)}`)
    }
  }))
}
