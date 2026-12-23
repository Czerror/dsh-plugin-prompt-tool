import type { Context } from '@deepseek-ai/cordis'
import type { ReadonlySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import { openSoulKnowledge } from '../host/soul-knowledge.ts'
import type { SoulKnowledgeOwner } from '../host/soul-knowledge.ts'
import type { RetrievalSession } from '../host/module-retrieval.ts'
import type { RetrievalEvent } from '../engine/retrieval-reference.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { isProtectedDataPath } from '../host/capability-resources.ts'
import { permissionFields, soulPermissions } from '../engine/soul-permissions.ts'

export function captureSoulPermissions(agent: Agent | undefined, moduleId: string) {
  if (!agent) throw new Error('Soul 权限需要真实会话')
  const permissions = soulPermissions(agent, moduleId)
  const verify = () => {
    const latest = soulPermissions(agent, moduleId)
    if (permissionFields.some(field => latest[field] !== permissions[field])) throw new Error('Soul 权限已变化，请重新操作')
  }
  return { permissions, verify }
}

export function assertSoulFileAccess(agent: Agent | undefined, moduleId: string, path: string) {
  const local = path.replaceAll('\\', '/').toLowerCase()
  if (/^data\/\.soul\/state-[a-f0-9]{64}\.json$/.test(local)) throw new Error('会话标记只能通过当前会话的状态或变量入口访问')
  if ((isProtectedDataPath(local) || local === 'data/.soul/self.md') && (!agent || soulPermissions(agent, moduleId).memory !== 'global')) {
    throw new Error('未获准读取完整账本或 SELF 快照')
  }
}

const MAX_KNOWLEDGE_EVENTS = 100000
const MAX_KNOWLEDGE_BYTES = 32 * 1024 * 1024
const KNOWLEDGE_PAGE_SIZE = 1000

type OpenSessionId = Parameters<SessionDataService['open']>[0]
type LogOffset = NonNullable<Parameters<ReadonlySessionData['readEvents']>[0]>

export async function loadKnowledgeSession(ctx: Context, id: string, signal?: AbortSignal): Promise<RetrievalSession | undefined> {
  signal?.throwIfAborted()
  const live = (ctx.get('sessions') as { get(id: string): RetrievalSession | undefined } | undefined)?.get(id)
  if (live) return live
  const sessionData = ctx.get('sessionData')
  if (!sessionData) throw new Error('历史会话持久服务不可用')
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
    if (data.seq > MAX_KNOWLEDGE_EVENTS) throw new Error('授权会话超出检索预算')
    const events: RetrievalEvent[] = []
    let bytes = 2
    let offset = 0
    while (offset < data.seq) {
      signal?.throwIfAborted()
      const end = Math.min(offset + KNOWLEDGE_PAGE_SIZE, data.seq)
      const page = await data.readEvents(offset as LogOffset, end as LogOffset)
      signal?.throwIfAborted()
      if (page.length === 0) break
      for (const event of page) {
        if (events.length >= MAX_KNOWLEDGE_EVENTS) throw new Error('授权会话超出检索预算')
        bytes += Buffer.byteLength(JSON.stringify(event)) + (events.length > 0 ? 1 : 0)
        if (bytes > MAX_KNOWLEDGE_BYTES) throw new Error('授权会话超出检索预算')
        events.push(event as unknown as RetrievalEvent)
      }
      offset += page.length
    }
    return { id, snapshotEvents: () => events }
  } finally {
    const closable = data as ReadonlySessionData & { close?: () => Promise<void> }
    if (typeof closable.close === 'function') await closable.close()
  }
}

export function installSoulKnowledge(ctx: Context): () => SoulKnowledgeOwner | undefined {
  let owner: SoulKnowledgeOwner | undefined
  ctx.inject(['storageDomain'], scope => {
    let active = true
    const opening = openSoulKnowledge(scope.storageDomain, (id, signal) => loadKnowledgeSession(scope, id, signal),
      message => scope.logger?.warn?.(message)).then(async value => {
      if (!active) await value.dispose()
      else owner = value
    }).catch(error => { scope.logger?.warn?.(`知识库持久状态不可用：${String(error)}`) })
    scope.effect(() => async () => {
      active = false
      const current = owner; owner = undefined
      await opening
      await current?.dispose()
    })
  })
  return () => owner
}
