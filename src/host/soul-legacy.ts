import { z } from 'zod'
import { revisionOf } from './module-write.ts'
import type { SoulKnowledgeOwner } from './soul-knowledge.ts'
import { readSoulLedgerProjection } from './soul-ledger.ts'

const digest = z.string().regex(/^[a-f0-9]{64}$/)
export const legacyGrant = z.strictObject({ entryId: digest, scope: z.string().min(1), revoked: z.boolean() })
const subject = z.strictObject({ moduleId: z.string().min(1) })
const selection = subject.extend({ entryId: digest, scope: z.enum(['project', 'general']) })
const request = z.discriminatedUnion('action', [
  subject.extend({ action: z.literal('legacy-list'), limit: z.int().min(1).max(30).default(10), cursor: z.string().max(128).optional() }),
  selection.extend({ action: z.literal('legacy-preview') }),
  selection.extend({ action: z.literal('legacy-confirm'), expectedRevision: digest }),
  selection.extend({ action: z.literal('legacy-revoke'), expectedRevision: digest }),
])
export type LegacyRequest = z.input<typeof request>
type Binding = NonNullable<ReturnType<SoulKnowledgeOwner['status']>['binding']>

export function manageLegacy(input: unknown, context: {
  directory: string; stamp: string; sessionId: string; project?: string; binding: Binding; previews: Map<string, string>
}) {
  const parsed = request.safeParse(input)
  if (!parsed.success) throw new Error('旧账请求无效。列表 limit 为 1–30，单条操作需 entryId 和 scope，确认或撤权还需 expectedRevision')
  const { directory, stamp, sessionId, project, binding, previews } = context
  const { revision, legacy = [] } = binding
  const command = parsed.data
  const ledger = readSoulLedgerProjection(directory)
  const recorded = new Set(binding.records?.map(row => row.entryId))
  const entries = ledger.entries.filter(row => !Object.hasOwn(row, 'origin') && !recorded.has(row.id))
  const version = [stamp, sessionId, project, revision, ledger.revision]
  if (command.action === 'legacy-list') {
    const { limit, cursor } = command
    const page = (offset: number) => offset + '.' + revisionOf(JSON.stringify([...version, limit, offset]))
    const offset = cursor === undefined ? 0 : Number(cursor.split('.')[0])
    if (cursor !== undefined && (!Number.isSafeInteger(offset) || offset < 1 || offset >= entries.length || cursor !== page(offset))) throw new Error('旧账游标已失效，请重新列出')
    const rows = entries.slice(offset, offset + limit).map(entry => ({
      id: entry.id, type: entry.type.slice(0, 64), t: entry.t.slice(0, 64), by: entry.by.slice(0, 128), summary: entry['概要'].slice(0, 160),
      scopes: legacy.filter(row => !row.revoked && row.entryId === entry.id && (row.scope === 'general' || row.scope === project)).map(row => row.scope === 'general' ? 'general' : 'project'),
    }))
    return { response: { entries: rows, total: entries.length, revision, ...(offset + limit < entries.length ? { nextCursor: page(offset + limit) } : {}) } }
  }
  const scope = command.scope === 'general' ? 'general' : project
  if (!scope || command.scope === 'project' && command.action !== 'legacy-revoke') throw new Error('旧项目授权仅支持在原范围撤销')
  const entry = entries.find(row => row.id === command.entryId)
  if (!entry) throw new Error('旧账条目不存在、内容已变或属于受控来源，请重新列出')
  const grant = legacy.find(row => row.entryId === entry.id && row.scope === scope)
  if (command.action === 'legacy-revoke') {
    if (command.expectedRevision !== revision || !grant || grant.revoked) throw new Error('旧账授权不存在或版本已变化，请重新列出')
    grant.revoked = true
  } else {
    if (legacy.some(row => row.entryId === entry.id && row.scope !== 'general')) throw new Error('不能将旧项目账目改为通用授权')
    const key = JSON.stringify([directory, sessionId])
    const expectedRevision = revisionOf(JSON.stringify([...version, entry.id, scope]))
    if (command.action === 'legacy-preview') {
      if (Buffer.byteLength(JSON.stringify(entry)) > 64 * 1024) throw new Error('单条旧账超过 64 KiB，无法完整预览')
      previews.set(key, expectedRevision)
      return { response: { state: command.action, entry, scope: command.scope, expectedRevision } }
    }
    if (command.expectedRevision !== expectedRevision || previews.get(key) !== expectedRevision) throw new Error('旧账预览已失效，请重新预览')
    previews.delete(key)
    if (grant) grant.revoked = false
    else legacy.push({ entryId: entry.id, scope, revoked: false })
  }
  return { legacy }
}
