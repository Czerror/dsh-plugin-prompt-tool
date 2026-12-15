import type { PromptMessage } from './compile/prompt-config.ts'

export type Session = import('@deepseek-ai/dsh-agent').Agent['session']
export type SessionEvent = ReturnType<Session['snapshotEvents']>[number]

interface HistoryEvent {
  seq: number
  type: string
  data: PromptMessage & { message?: PromptMessage; turn?: number; name?: string; arguments?: unknown }
}

interface History {
  snapshotEvents?(): readonly HistoryEvent[]
  surface?: { nodes?: readonly number[] }
}

export function historyEvents(session: unknown): readonly HistoryEvent[] {
  const snapshot = (session as History | undefined)?.snapshotEvents?.()
  return Array.isArray(snapshot) ? snapshot : []
}

export const TOOL_INVOCATION_EVENT_TYPES = Object.freeze(['tool/call', 'tool/ptc-dispatch'])

export function viewRestricted(session: unknown, events: readonly unknown[] = historyEvents(session)): session is { surface: { nodes: readonly number[] } } {
  const nodes = (session as History | undefined)?.surface?.nodes
  return Array.isArray(nodes) && nodes.every(seq => events[seq] !== undefined)
}

export function currentEvents(session: unknown) {
  const events = historyEvents(session)
  if (!viewRestricted(session, events)) return events
  return session.surface.nodes.map(seq => events[seq]!)
}

// shortcut: 宿主扩展 SURFACE_EVENT_TYPES 时同步此集合，否则新消息会按完整历史计数。
export const SURFACE_MESSAGE_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])
