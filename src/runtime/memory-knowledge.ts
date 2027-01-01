import type { Context } from '@deepseek-ai/cordis'
import type { ReadonlySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import type { RetrievalSession } from '../host/module-retrieval.ts'
import type { RetrievalEvent } from '../engine/retrieval-reference.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'

export function rootSession(ctx: Context, agent: Agent) {
  const { origin, delegationDepth, parentSession } = agent.session.header
  if (origin !== 'subagent' && !delegationDepth) return agent.session
  const root = ctx.get('subagents')?.rootOf(agent)
  return parentSession && root ? root.session : agent.session
}

const MAX_KNOWLEDGE_EVENTS = 100000
const MAX_KNOWLEDGE_BYTES = 32 * 1024 * 1024
const KNOWLEDGE_PAGE_SIZE = 1000

type OpenSessionId = Parameters<SessionDataService['open']>[0]
type LogOffset = NonNullable<Parameters<ReadonlySessionData['readEvents']>[0]>

export async function loadKnowledgeSession(ctx: Context, id: string, signal?: AbortSignal, seq?: number): Promise<RetrievalSession | undefined> {
  signal?.throwIfAborted()
  const sessionId = id as OpenSessionId
  const live = ctx.get('sessions')?.get(sessionId)
  if (live && seq === undefined) return live
  const sessionData = ctx.get('sessionData')
  if (!live && !sessionData) throw new Error('历史会话持久服务不可用')
  const data = live ?? await sessionData!.open(
    sessionId,
    signal === undefined ? { mode: 'read' } : { mode: 'read', signal },
  ).catch((error: unknown) => {
    signal?.throwIfAborted()
    if (error instanceof Error && error.name === 'SessionPersistenceNotFoundError'
      && 'sessionId' in error && error.sessionId === id && ctx.get('sessionPersistence')) return undefined
    throw error
  })
  if (!data) return undefined
  const offset = seq ?? 0
  const count = seq === undefined ? data.seq : 1
  if (count > MAX_KNOWLEDGE_EVENTS) throw new Error('历史会话超出检索预算')
  if (seq !== undefined && (!Number.isSafeInteger(seq) || seq < 0 || seq >= data.seq)) throw new Error('原始事件缺失')
  const events: RetrievalEvent[] = []
  let bytes = 2
  while (events.length < count) {
    signal?.throwIfAborted()
    const from = offset + events.length
    const size = Math.min(KNOWLEDGE_PAGE_SIZE, count - events.length)
    const page = await data.readEvents(from as LogOffset, (from + size) as LogOffset)
    signal?.throwIfAborted()
    if (page.length !== size) throw new Error('原始事件缺失')
    for (const event of page) {
      if (seq !== undefined && (event.seq !== seq || event.type !== 'user/message')) throw new Error('原始事件已变化')
      bytes += Buffer.byteLength(JSON.stringify(event)) + (events.length > 0 ? 1 : 0)
      if (bytes > MAX_KNOWLEDGE_BYTES) throw new Error('历史会话超出检索预算')
      events.push(event)
    }
  }
  return { id, header: data.header, snapshotEvents: () => events }
}
