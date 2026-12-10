export function historyEvents(session) {
  const snapshot = session?.snapshotEvents?.()
  return Array.isArray(snapshot) ? snapshot : []
}

export const TOOL_INVOCATION_EVENT_TYPES = Object.freeze(['tool/call', 'tool/ptc-dispatch'])

export function viewRestricted(session, events = historyEvents(session)) {
  const nodes = session?.surface?.nodes
  return Array.isArray(nodes) && nodes.every(seq => events[seq] !== undefined)
}

export function currentEvents(session) {
  const events = historyEvents(session)
  if (!viewRestricted(session, events)) return events
  return session.surface.nodes.map(seq => events[seq])
}

// shortcut: 宿主扩展 SURFACE_EVENT_TYPES 时同步此集合，否则新消息会按完整历史计数。
export const SURFACE_MESSAGE_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])
