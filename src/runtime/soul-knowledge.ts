import type { Context } from '@deepseek-ai/cordis'
import type { ReadonlySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import type { RetrievalSession } from '../host/module-retrieval.ts'
import type { RetrievalEvent } from '../engine/retrieval-reference.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { isProtectedDataPath, isRetiredMemoryPath } from '../host/capability-resources.ts'
import { permissionFields, soulPermissions } from '../engine/soul-permissions.ts'

export function soulRoot(ctx: Context, agent: Agent) {
  const { origin, delegationDepth, parentSession } = agent.session.header
  if (origin !== 'subagent' && !delegationDepth) return agent.session
  const root = ctx.get('subagents')?.rootOf(agent)
  if (!parentSession || !root || root === agent) throw new Error('子代理真实委派关系不可核实')
  return root.session
}

export function captureSoulPermissions(agent: Agent | undefined, moduleId: string, fields: readonly (typeof permissionFields)[number][] = permissionFields) {
  if (!agent) throw new Error('Soul 权限需要真实会话')
  const permissions = soulPermissions(agent, moduleId)
  const verify = () => {
    const latest = soulPermissions(agent, moduleId)
    if (fields.some(field => latest[field] !== permissions[field])) throw new Error('Soul 权限已变化，请重新操作')
  }
  return { permissions, verify }
}

export function assertSoulFileAccess(agent: Agent | undefined, moduleId: string, path: string) {
  const local = path.replaceAll('\\', '/').toLowerCase()
  if (/^data\/\.soul\/state-[a-f0-9]{64}\.json$/.test(local)) throw new Error('会话标记只能通过当前会话的状态或变量入口访问')
  if (isRetiredMemoryPath(local)) throw new Error('旧记忆路径已停用，不能通过模块工具访问')
  if ((isProtectedDataPath(local) || local === 'data/.soul/overview.md') && (!agent || soulPermissions(agent, moduleId).memory !== 'global')) {
    throw new Error('未获准读取完整账本或 SELF 快照')
  }
}

const MAX_KNOWLEDGE_EVENTS = 100000
const MAX_KNOWLEDGE_BYTES = 32 * 1024 * 1024
const KNOWLEDGE_PAGE_SIZE = 1000

type OpenSessionId = Parameters<SessionDataService['open']>[0]
type LogOffset = NonNullable<Parameters<ReadonlySessionData['readEvents']>[0]>

export async function loadKnowledgeSession(ctx: Context, id: string, signal?: AbortSignal, userSeqs?: ReadonlySet<number>): Promise<RetrievalSession | undefined> {
  signal?.throwIfAborted()
  if (userSeqs?.size === 0) return { id, snapshotEvents: () => [] }
  const live = (ctx.get('sessions') as { get(id: string): RetrievalSession | undefined } | undefined)?.get(id)
  if (live) return live
  const sessionData = ctx.get('sessionData')
  if (!sessionData) throw new Error('历史会话持久服务不可用')
  if (userSeqs && userSeqs.size > MAX_KNOWLEDGE_EVENTS) throw new Error('授权会话超出检索预算')
  const seqs = userSeqs && [...userSeqs].sort((a, b) => a - b)
  const data = await sessionData.open(
    id as OpenSessionId,
    signal === undefined ? { mode: 'read' } : { mode: 'read', signal },
  ).catch((error: unknown) => {
    signal?.throwIfAborted()
    if (error instanceof Error && error.name === 'SessionPersistenceNotFoundError'
      && 'sessionId' in error && error.sessionId === id && ctx.get('sessionPersistence')) return undefined
    throw error
  })
  if (!data) return undefined
  try {
    const count = seqs?.length ?? data.seq
    if (count > MAX_KNOWLEDGE_EVENTS) throw new Error('授权会话超出检索预算')
    if (seqs?.some(seq => !Number.isSafeInteger(seq) || seq < 0 || seq >= data.seq)) throw new Error('授权原始事件缺失')
    const events: RetrievalEvent[] = []
    let bytes = 2
    while (events.length < count) {
      signal?.throwIfAborted()
      const offset = seqs?.[events.length] ?? events.length
      let size = Math.min(KNOWLEDGE_PAGE_SIZE, count - events.length)
      if (seqs) {
        size = 1
        while (size < KNOWLEDGE_PAGE_SIZE && seqs[events.length + size] === offset + size) size++
      }
      const page = await data.readEvents(offset as LogOffset, (offset + size) as LogOffset)
      signal?.throwIfAborted()
      if (seqs && page.length !== size) throw new Error('授权原始事件缺失')
      if (page.length === 0) break
      for (const event of page) {
        if (seqs && (event.seq !== seqs[events.length] || event.type !== 'user/message')) throw new Error('授权原始事件已变化')
        if (events.length >= MAX_KNOWLEDGE_EVENTS) throw new Error('授权会话超出检索预算')
        bytes += Buffer.byteLength(JSON.stringify(event)) + (events.length > 0 ? 1 : 0)
        if (bytes > MAX_KNOWLEDGE_BYTES) throw new Error('授权会话超出检索预算')
        events.push(event as unknown as RetrievalEvent)
      }
    }
    return { id, header: data.header, snapshotEvents: () => events }
  } finally {
    const closable = data as ReadonlySessionData & { close?: () => Promise<void> }
    if (typeof closable.close === 'function') await closable.close()
  }
}
