export { historyEvents, viewRestricted, currentEvents } from '../internal/history-view.ts'

export type Session = import('@deepseek-ai/dsh-agent').Agent['session']
export type SessionEvent = ReturnType<Session['snapshotEvents']>[number]

export const TOOL_INVOCATION_EVENT_TYPES = Object.freeze(['tool/call', 'tool/ptc-dispatch'])

// shortcut: 宿主扩展 SURFACE_EVENT_TYPES 时同步此集合，否则新消息会按完整历史计数。
export const SURFACE_MESSAGE_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])
