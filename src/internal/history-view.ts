import type { PromptMessage } from '../engine/compile/prompt-config.ts'
import { record } from '../engine/registry/definitions.ts'

interface HistoryEvent {
  seq: number
  type: string
  data: PromptMessage & { message?: PromptMessage; turn?: number; name?: string; arguments?: unknown }
}
export interface DeliverySource extends Record<string, unknown> {
  moduleId?: string
  ruleId?: string
  actionId?: string
  sections?: Array<{ name?: string; text?: string }>
}
export interface Message { source?: DeliverySource; [key: string]: unknown }
export interface EventRecord { seq?: number; data?: unknown }
export interface VisibleMessage { event: EventRecord; seq: number; message: Message }
interface History {
  seq?: number
  snapshotEvents?(): readonly HistoryEvent[]
  deriveEventMessage?(event: EventRecord): Message | null | undefined
  surface?: {
    nodes?: readonly number[]
    replaceGeneration?: number
    contentGeneration?: number
    deriveEventMessage?: History['deriveEventMessage']
  }
}

export function historyEvents(session: unknown): readonly HistoryEvent[] {
  const snapshot = (session as History | undefined)?.snapshotEvents?.()
  return Array.isArray(snapshot) ? snapshot : []
}

export function viewRestricted(session: unknown, events: readonly unknown[] = historyEvents(session)): session is { surface: { nodes: readonly number[] } } {
  const nodes = (session as History | undefined)?.surface?.nodes
  return Array.isArray(nodes) && nodes.every(seq => events[seq] !== undefined)
}

function visibleEvents(session: unknown, events: readonly HistoryEvent[]) {
  if (!viewRestricted(session, events)) return events
  return session.surface.nodes.map(seq => events[seq]!)
}

export function currentEvents(session: unknown) {
  return visibleEvents(session, historyEvents(session))
}

export function eventMessage(event: unknown) {
  if (!record(event) || !record(event.data)) return
  const data = event.data
  const message = record(data.message) ? data.message : data
  return record(message.source) ? message as Message & { source: DeliverySource } : undefined
}

export function conversationText(content: unknown) {
  if (!Array.isArray(content)) return ''
  return content.map(block => record(block) && (block.type === 'text' || block.type === undefined)
    && typeof block.text === 'string' ? block.text : '').join('')
}

export function messageProjector(input: unknown) {
  const session = input as History | undefined
  const owner = typeof session?.deriveEventMessage === 'function' ? session : session?.surface
  if (typeof owner?.deriveEventMessage === 'function') return owner.deriveEventMessage.bind(owner)
}

function projectMessages(input: unknown, events: readonly HistoryEvent[], visible: readonly HistoryEvent[]) {
  const derive = messageProjector(input)
  const seen = new Set<number>()
  const out: VisibleMessage[] = []
  for (const event of visible) {
    const seq = Number.isSafeInteger(event.seq) ? event.seq : events.indexOf(event)
    if (seq < 0 || seen.has(seq)) continue
    seen.add(seq)
    const message = derive ? derive(event) : eventMessage(event)
    if (message != null) out.push({ event, seq, message })
  }
  return out
}

export function visibleMessages(input: unknown) {
  const events = historyEvents(input)
  return projectMessages(input, events, visibleEvents(input, events))
}

function snapshot(session: History | undefined, seq?: number, replace?: number, content?: number) {
  const events = historyEvents(session)
  const surface = session?.surface
  let visible: readonly HistoryEvent[] | undefined
  let messages: VisibleMessage[] | undefined
  return {
    session, surface, seq, replace, content, events,
    get visible() { return visible ??= visibleEvents(session, events) },
    get messages() { return messages ??= projectMessages(session, events, this.visible) },
  }
}

const frames = new WeakMap<object, ReturnType<typeof snapshot>>()

export function frameHistory(input: unknown, subject?: object) {
  const session = input as History | undefined
  if (!subject || subject === session || !session?.surface) return snapshot(session)
  const { seq, surface } = session
  const { replaceGeneration: replace, contentGeneration: content } = surface
  if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(replace) || !Number.isSafeInteger(content)) return snapshot(session)
  const old = frames.get(subject)
  if (old && old.session === session && old.surface === surface && old.seq === seq && old.replace === replace && old.content === content) return old
  const next = snapshot(session, seq, replace, content)
  frames.set(subject, next)
  return next
}
