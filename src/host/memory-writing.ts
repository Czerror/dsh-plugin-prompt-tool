import type { RetrievalSession } from './module-retrieval.ts'
import { isRetrievalUserEvent, retrievalEventRevision } from './retrieval-events.ts'
import { revisionOf } from './module-write.ts'
import type { ContinuitySource } from './memory-knowledge.ts'

const messageId = (event: unknown) => (event as { data?: { id?: string } } | undefined)?.data?.id

export function latestHumanInput(session: RetrievalSession | undefined) {
  return messageId(session?.snapshotEvents().findLast(isRetrievalUserEvent))
}

export function recordOrigin(sessionId: string, operation: string, input?: { session: RetrievalSession; root?: RetrievalSession }): ContinuitySource {
  if (input && input.session.id !== sessionId) throw new Error('写账会话身份已变化')
  const root = input?.root ?? input?.session
  const event = input?.session.snapshotEvents().findLast(event => isRetrievalUserEvent(event)
    || root?.id !== sessionId && event.type === 'user/message' && (event as { data?: { source?: { kind?: string } } }).data?.source?.kind === 'agent-message')
  const rootMessageId = root?.id === sessionId ? messageId(event) : latestHumanInput(root)
  return {
    operation, sessionId, rootSessionId: root?.id ?? sessionId, ...(rootMessageId ? { rootMessageId } : {}),
    sourceId: 'entry:' + revisionOf(JSON.stringify([sessionId, operation])),
    seq: event?.seq ?? -1, time: event?.time ?? Date.now(), version: event ? retrievalEventRevision(event) : '',
  }
}
