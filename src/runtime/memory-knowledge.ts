import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { RetrievalEvent } from '../engine/retrieval-reference.ts'

export function rootSession(ctx: Context, agent: Agent) {
  const { origin, delegationDepth, parentSession } = agent.session.header
  if (origin !== 'subagent' && !delegationDepth) return agent.session
  const root = ctx.get('subagents')?.rootOf(agent)
  return parentSession && root ? root.session : agent.session
}

type Session = Agent['session']

export async function readEvidenceEvent(ctx: Context, id: string, seq: number, signal?: AbortSignal): Promise<RetrievalEvent | undefined> {
  signal?.throwIfAborted()
  const sessionId = id as Session['id']
  const live = ctx.get('sessions')?.get(sessionId)
  if (live) {
    if (live.id !== id) return
    const [event] = await live.readEvents(seq as Session['seq'], (seq + 1) as Session['seq'])
    signal?.throwIfAborted()
    return event
  }
  // sessionData.open 会重放整个日志，离线追溯只需读取引用指向的一条事件。
  const persistence = ctx.get('sessionPersistence')
  if (!persistence) throw new Error('会话持久服务不可用')
  const options = signal && { signal }
  try {
    await using handle = await persistence.open(sessionId, 'read', options)
    if (handle.id !== id) return
    const { events } = await handle.read(seq, 1, options)
    signal?.throwIfAborted()
    return events[0]
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof Error && error.name === 'SessionPersistenceNotFoundError'
      && 'sessionId' in error && error.sessionId === id) return
    throw error
  }
}
