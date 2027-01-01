import type { RetrievalEvent } from '../engine/retrieval-reference.ts'
import { canonicalToolName, MODULE_TOOL_NAMES } from '../shared/capabilities/catalog.ts'
import { revisionOf as digest } from './module-write.ts'

type EventData = { id?: string; text?: string; source?: { kind?: string; callId?: string }; content?: Array<{ type: string; text?: string }>; message?: EventData; callId?: string; name?: string; arguments?: string; toolCallId?: string }
const eventData = (event: RetrievalEvent): EventData => (event as RetrievalEvent & { data?: EventData }).data ?? {}
export const isRetrievalUserEvent = (event: RetrievalEvent): boolean => event.type === 'user/message' && eventData(event).source?.kind === 'user'
const eventRevisions = new WeakMap<RetrievalEvent, string>()
const DERIVED_HISTORY_TOOLS = new Set<string>([
  ...Object.values(MODULE_TOOL_NAMES),
  'module_rules_read', 'module_rules_edit', 'module_file_read', 'module_file_append',
  'module_search', 'module_open', 'soul_state', 'module_variables',
])
export function retrievalEventRevision(event: RetrievalEvent): string {
  let revision = eventRevisions.get(event)
  if (!revision) { revision = digest(JSON.stringify(event)); eventRevisions.set(event, revision) }
  return revision
}

type ToolCalls = Map<string, string>
const callIdOf = (message: EventData) => message.source?.callId ?? message.toolCallId
const textBlock = (block: { type: string; text?: string }) => block.type === 'text' && typeof block.text === 'string'

function visibleMessage(event: RetrievalEvent, calls: ToolCalls, legacyUserText = false) {
  const data = eventData(event)
  if (event.type === 'tool/call' && typeof data.callId === 'string' && typeof data.name === 'string') {
    calls.set(data.callId, data.name)
  }
  if (!['user/message', 'assistant/message', 'tool/result'].includes(event.type)) return
  const message = event.type === 'user/message' ? data : data.message
  if (!message || ['runtime-context', 'system-prompt', 'plugin'].includes(message.source?.kind ?? '')) return
  if (event.type === 'user/message' && !['user', 'agent-message'].includes(message.source?.kind ?? '') && !(legacyUserText && !message.source && typeof message.text === 'string')) return
  if (event.type === 'assistant/message' && message.source?.kind !== 'model') return
  if (event.type === 'tool/result') {
    const name = calls.get(callIdOf(message) ?? '')
    if (name === undefined || DERIVED_HISTORY_TOOLS.has(canonicalToolName(name))) return
  }
  if (event.type === 'user/message' && message.source?.kind === 'user') return message
  if (message.content?.some(textBlock) ?? (legacyUserText && typeof message.text === 'string')) return message
}

export function publicEventSequences(events: readonly RetrievalEvent[], start = 0, selected?: ReadonlySet<number>) {
  const calls: ToolCalls = new Map()
  if (start > 0) {
    const missing = new Set<string>()
    for (let i = start; i < events.length; i++) {
      const event = events[i]!
      if (event.type === 'tool/result') missing.add(callIdOf(eventData(event).message ?? {}) ?? '')
    }
    for (let i = start - 1; i >= 0 && missing.size; i--) {
      const event = events[i]!
      if (event.type !== 'tool/call') continue
      const { callId, name } = eventData(event)
      if (typeof callId === 'string' && typeof name === 'string' && missing.delete(callId)) calls.set(callId, name)
    }
  }
  const visible = new Set<number>()
  for (let i = start; i < events.length; i++) {
    const event = events[i]!
    if (selected && event.type !== 'tool/call' && !selected.has(event.seq)) continue
    if (visibleMessage(event, calls)) visible.add(event.seq)
  }
  return visible
}

export interface ProjectedEvent { event: RetrievalEvent; content: string; revision?: string }

export function createRetrievalEventProjection(legacyUserText = false) {
  let previous: readonly RetrievalEvent[] = [], contentBytes = 0
  let bySeq = new Map<number, ProjectedEvent>(), calls = new Map<string, string>()
  return (events: readonly RetrievalEvent[]) => {
    if (events !== previous) {
      const append = events.length >= previous.length && previous.every((event, index) => events[index] === event)
      if (!append) { bySeq = new Map(); calls = new Map(); contentBytes = 0 }
      for (let i = append ? previous.length : 0; i < events.length; i++) {
        const event = events[i]!
        const message = visibleMessage(event, calls, legacyUserText)
        if (!message) continue
        const content = message.content?.filter(textBlock).map(block => ({ type: 'text', text: block.text! }))
          ?? (legacyUserText && typeof message.text === 'string' ? [{ type: 'text', text: message.text }] : [])
        const source = event.type === 'tool/result'
          ? { kind: 'tool', callId: callIdOf(message), name: calls.get(callIdOf(message) ?? '') }
          : { kind: message.source?.kind ?? (event.type === 'assistant/message' ? 'model' : 'unknown') }
        const projected = JSON.stringify({ seq: event.seq, type: event.type, ...(event.time === undefined ? {} : { time: event.time }), source, content })
        bySeq.set(event.seq, { event, content: projected })
        contentBytes += Buffer.byteLength(projected)
      }
      previous = events
    }
    return { bySeq, contentBytes }
  }
}
