import { labelOf, requireString } from './shared.mjs'
import { newMessageId } from '../shared.mjs'
import { isPluginKind, pluginKind } from '../source-kind.mjs'

export function prepareInboxPrepend(action, plugin) {
  const label = labelOf(action)
  const target = action.target ?? 'next-turn'
  if (target !== 'next-turn' && target !== 'next-step') {
    throw new TypeError(`${plugin}: ${label}.target must be "next-turn" or "next-step"`)
  }
  const text = requireString(action.text, `${label}.text`, plugin)
  if (text.length === 0) return
  return (_ctx, { warnOnce, on, collect, take }) => collect(on('agent/inbox/inserted', ({ agent, message } = {}) => {
    try {
      if (agent?.session === undefined) return
      if (typeof agent?.inbox?.prepend !== 'function') return
      if (isPluginKind(message?.source?.kind)) return
      if (typeof action.match === 'function' && action.match(agent, message) !== true) return
      if (!take({ agent })) return
      agent.inbox.prepend(target, {
        id: newMessageId(`action-${label}`),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: pluginKind(label), plugin: label, form: 'notice', summary: `${label} ${target}` },
      })
    } catch (error) {
      warnOnce(`${plugin}: inbox-prepend action ${label} failed: ${String(error?.message ?? error)}`)
    }
  }))
}
