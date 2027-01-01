import { isDeepStrictEqual } from 'node:util'
import { randomBytes } from 'node:crypto'
import { appendFileSync, lstatSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import type { ToolExecutionSuccess } from '@deepseek-ai/dsh-tools'
import { resolveModuleFilePath, resolveModuleReadPath } from './module-file-path.ts'
import { ensureLedgerDirectory, LEDGER_PATH } from './capability-resources.ts'
import { MAX_DATA_FILE_BYTES, readModuleFile } from './module-files.ts'
import { revisionOf as hash, canonicalDirectory, withModuleLock } from './module-write.ts'
import { recorded } from './memory-storage.ts'
import type { ContinuitySource } from './memory-knowledge.ts'

type LedgerCaller = { sessionId: string | undefined; signal?: AbortSignal; origin?: ContinuitySource }
type MemoryLedgerInput = {
  type: string; text: string; data?: ToolExecutionSuccess['value']; ref?: string
  pending?: boolean; handoff?: boolean; targetId?: string; invalidate?: boolean
}
type EventFields = Omit<MemoryLedgerInput, 'invalidate'> & { event: 'append' | 'close' | 'invalidate'; outcome?: string }
type LedgerRow = Record<string, ToolExecutionSuccess['value']> & EventFields & { id: string; t: string; by: string }
interface LedgerQuery { limit?: number; type?: string; view?: string; cursor?: string; query?: string; targetId?: string }
const originSchema = recorded.omit({ entryId: true, pending: true })
const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)

function assertOrigin(origin: unknown, author: string): asserts origin is ContinuitySource | undefined {
  if (origin === undefined) return
  const source = originSchema.safeParse(origin)
  if (!source.success || source.data.sessionId !== author) throw new Error('账本来源无效或与作者身份不匹配')
}

function createIndex() {
  return {
    content: '', revision: hash(''), bytes: 0,
    entries: [] as LedgerRow[],
    fields: new Map<string, { row: LedgerRow; terms: string[]; revision?: LedgerRow }>(),
    pending: new Map<string, LedgerRow>(),
    origins: new Map<string, ContinuitySource | undefined>(),
    operations: new Map<string, LedgerRow>(),
  }
}
type Index = ReturnType<typeof createIndex>
const cache = new Map<string, Index>()
export const clearLedgerIndex = () => cache.clear()

// 写入和回放共用目标校验。修订收口结论时，只改变该结论的有效性。
function targetOf(index: Index, fields: EventFields) {
  if (fields.targetId === undefined && fields.event === 'append') return
  const target = validId(fields.targetId) && index.fields.get(fields.targetId)
  if (!target || target.row.event === 'invalidate') throw new Error('账本修订目标不可用')
  if (fields.event === 'close' && !target.row.pending) throw new Error('仅未结事项可收口')
  return target
}

function consume(index: Index, line: string) {
  const row = JSON.parse(line) as LedgerRow
  if (!validId(row?.id) || index.fields.has(row.id) || typeof row.by !== 'string' || typeof row.t !== 'string'
    || typeof row.type !== 'string' || typeof row.text !== 'string' || !['append', 'close', 'invalidate'].includes(row.event)) {
    throw new Error(`账本第 ${index.entries.length + 1} 条记录无效`)
  }
  const origin: unknown = row.origin
  assertOrigin(origin, row.by)
  const target = targetOf(index, row)
  if (target) {
    if (target.revision) throw new Error('账本目标存在重复修订')
    target.revision = row
    index.pending.delete(target.row.id)
  }
  const terms = [row.text, row.type, row.outcome, row.ref, JSON.stringify(row.data)]
    .filter((value): value is string => typeof value === 'string').map(value => value.toLowerCase())
  index.entries.push(row)
  index.fields.set(row.id, { row, terms })
  index.origins.set(row.id, origin)
  if (origin) index.operations.set(origin.operation, row)
  if (row.pending) index.pending.set(row.id, row)
}

function acquire(moduleDir: string) {
  const key = canonicalDirectory(moduleDir)
  const { content, bytes } = readModuleFile(moduleDir, LEDGER_PATH)
  let index = cache.get(key)
  cache.delete(key)
  if (!index || !content.startsWith(index.content) || (content !== index.content && !index.content.endsWith('\n'))) index = createIndex()
  if (content !== index.content) {
    for (const line of content.slice(index.content.length).split('\n')) if (line.trim()) consume(index, line)
    index.content = content
    index.revision = hash(content)
    index.bytes = bytes * 2 + index.fields.size * 512
  }
  cache.set(key, index)
  let size = [...cache.values()].reduce((sum, item) => sum + item.bytes, 0)
  for (const [oldKey, old] of cache) {
    if (cache.size <= 4 && size <= 32 * 1024 * 1024) break
    cache.delete(oldKey)
    size -= old.bytes
  }
  return index
}

export function ledgerVersion(moduleDir: string) {
  const file = resolveModuleReadPath(moduleDir, LEDGER_PATH, ['data'])
  const stat = lstatSync(file, { throwIfNoEntry: false, bigint: true })
  if (!stat) return ''
  if (!stat.isFile()) throw new Error('账本版本不可用')
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

function historyEntry(index: Index, row: LedgerRow): LedgerRow {
  const revision = index.fields.get(row.id)?.revision
  if (!revision) return row
  const key = revision.event === 'close' ? 'closedBy' : revision.event === 'invalidate' ? 'invalidatedBy' : 'supersededBy'
  return { ...row, [key]: revision.id }
}

function overview(index: Index) {
  return { revision: index.revision, total: index.entries.length, open: index.pending.size,
    pendingVersion: hash(JSON.stringify([...index.pending.keys()])),
    items: [...index.pending.values()].map(row => ({ id: row.id, summary: row.text })) }
}

export function readMemoryLedgerProjection(moduleDir: string) {
  const index = acquire(moduleDir)
  return structuredClone({ ...overview(index), entries: index.entries, items: [...index.pending.values()].map(entry => ({ id: entry.id, entry })) })
}

export function readLedgerIndex(moduleDir: string) {
  const index = acquire(moduleDir)
  const current = (id: string) => {
    const item = index.fields.get(id)
    return !!item && item.row.event !== 'invalidate' && !item.revision
  }
  return {
    overview: () => overview(index),
    origins: index.origins as ReadonlyMap<string, ContinuitySource | undefined>,
    entry(id: string): Readonly<LedgerRow> | undefined { return index.fields.get(id)?.row },
    current,
    find(query?: string, targetId?: string) {
      if (targetId) {
        const row = index.fields.get(targetId)?.row
        return row ? [historyEntry(index, row)] : []
      }
      const hits: LedgerRow[] = []
      for (let i = index.entries.length - 1; i >= 0; i--) {
        const row = index.entries[i]!
        if (!current(row.id)) continue
        if (query ? index.fields.get(row.id)!.terms.some(value => value.includes(query)) : row.pending || row.handoff) hits.push(row)
      }
      return hits
    },
  }
}

export function readMemoryLedger(moduleDir: string, options: LedgerQuery = {}) {
  const limit = options.limit ?? 30
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('账本读取 limit 必须为 1–100')
  if (options.type !== undefined) validateText(options.type, 'type', 128)
  const view = options.view ?? 'history'
  if (view !== 'history' && view !== 'pending') throw new Error('未知账本视图')
  if (options.query !== undefined) validateText(options.query, 'query')
  if (options.targetId !== undefined && !validId(options.targetId)) throw new Error('账本引用无效')
  const query = options.query?.trim().toLowerCase()
  const index = acquire(moduleDir)
  const { revision, fields } = index
  const history = view === 'history'
  const target = options.targetId && (history ? fields.get(options.targetId)?.row : index.pending.get(options.targetId))
  const candidates = options.targetId ? (target ? [target] : []) : history ? index.entries : [...index.pending.values()]
  const rows = options.type || query ? candidates.filter(row => (!options.type || row.type === options.type)
    && (!query || fields.get(row.id)?.terms.some(value => value.includes(query)))) : candidates
  const filter = hash(JSON.stringify([view, options.type, limit, query, options.targetId]))
  let offset = history ? rows.length : 0
  if (options.cursor !== undefined) {
    if (typeof options.cursor !== 'string' || options.cursor.length > 2048) throw new Error('账本游标无效')
    let cursor: { revision: string; filter: string; offset: number }
    try { cursor = JSON.parse(Buffer.from(options.cursor, 'base64url').toString('utf8')) } catch { throw new Error('账本游标无效') }
    if (!cursor || Object.keys(cursor).sort().join(',') !== 'filter,offset,revision' || cursor.revision !== revision || cursor.filter !== filter
      || !Number.isSafeInteger(cursor.offset) || cursor.offset < 0 || cursor.offset >= rows.length) throw new Error('账本游标已失效或不匹配')
    offset = cursor.offset
  }
  const start = history ? Math.max(0, offset - limit) : offset
  const entries = rows.slice(start, history ? offset : offset + limit).map(row => historyEntry(index, row))
  if (Buffer.byteLength(JSON.stringify(entries)) > 64 * 1024) throw new Error('账本读取结果超过 64 KiB，请降低 limit')
  const next = history ? start : offset + limit
  const nextCursor = next > 0 && next < rows.length ? Buffer.from(JSON.stringify({ revision, filter, offset: next })).toString('base64url') : undefined
  return { entries: structuredClone(entries), total: rows.length, revision, ...(nextCursor ? { nextCursor } : {}) }
}

function validateText(value: unknown, field: string, limit = 8192): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > limit) throw new Error(`账本 ${field} 必须非空且不超过 ${limit} 字节`)
}

function createEntry(fields: EventFields, by: string, origin?: ContinuitySource): LedgerRow {
  return { ...fields, id: randomBytes(32).toString('hex'), t: new Date().toISOString(), by, ...(origin ? { origin: { ...origin } } : {}) }
}

function appendEntries(moduleDir: string, index: Index, entries: LedgerRow[], signal?: AbortSignal) {
  const prefix = index.content && !index.content.endsWith('\n') ? '\n' : ''
  const lines = prefix + entries.map(entry => JSON.stringify(entry)).join('\n') + '\n'
  if (Buffer.byteLength(index.content) + Buffer.byteLength(lines) > MAX_DATA_FILE_BYTES) throw new Error('账本超过 8 MiB')
  ensureLedgerDirectory(moduleDir)
  const file = resolveModuleFilePath(moduleDir, LEDGER_PATH, ['data'])
  signal?.throwIfAborted()
  appendFileSync(file, lines, 'utf8')
}

export function invalidateMemoryEntries(moduleDir: string, targetIds: ReadonlySet<string>, caller: LedgerCaller): void {
  const { sessionId, signal } = caller
  if (!sessionId?.trim()) throw new Error('账本写入需要真实会话身份')
  withModuleLock(dirname(moduleDir), basename(moduleDir), () => {
    signal?.throwIfAborted()
    const index = acquire(moduleDir)
    const entries = Array.from(targetIds, targetId => {
      const fields: EventFields = { event: 'invalidate', type: 'invalidate', text: '整理时移除', targetId }
      if (targetOf(index, fields)?.revision) throw new Error('账本目标已修订或收口，请重新核对')
      return createEntry(fields, sessionId)
    })
    appendEntries(moduleDir, index, entries, signal)
  })
}

function writeEntry(moduleDir: string, fields: EventFields, caller: LedgerCaller) {
  const { sessionId, origin, signal } = caller
  if (!sessionId?.trim()) throw new Error('账本写入需要真实会话身份')
  assertOrigin(origin, sessionId)
  if (fields.ref !== undefined) validateText(fields.ref, 'ref')
  return withModuleLock(dirname(moduleDir), basename(moduleDir), () => {
    signal?.throwIfAborted()
    const index = acquire(moduleDir)
    const existing = origin && index.operations.get(origin.operation)
    if (existing) {
      const { id: _id, by, t: _time, origin: _source, ...saved } = existing
      if (by !== sessionId || !isDeepStrictEqual(saved, fields)) throw new Error('同一账本操作不能替换内容')
      return { entry: structuredClone(existing), appended: false }
    }
    const revision = targetOf(index, fields)?.revision
    if (revision) {
      if (fields.event === 'close' && revision.event === 'close' && revision.outcome === fields.outcome && !index.fields.get(revision.id)?.revision) {
        return { entry: structuredClone(revision), appended: false }
      }
      throw new Error('账本目标已修订或收口，请重新核对')
    }
    const entry = createEntry(fields, sessionId, origin)
    appendEntries(moduleDir, index, [entry], signal)
    return { entry, appended: true }
  })
}

export function closeMemoryLedger(moduleDir: string, input: { targetId: string; outcome: string; reason: string; ref?: string }, caller: LedgerCaller) {
  if (Object.keys(input).some(key => !['targetId', 'outcome', 'reason', 'ref'].includes(key))) throw new Error('收口包含未知字段')
  validateText(input.reason, 'reason')
  validateText(input.outcome, 'outcome')
  validateText(input.targetId, 'targetId')
  const { reason, ...fields } = input
  return writeEntry(moduleDir, { ...fields, event: 'close', type: 'close', text: reason }, caller)
}

export function appendMemoryLedger(moduleDir: string, input: MemoryLedgerInput, caller: LedgerCaller) {
  if (Object.keys(input).some(key => !['type', 'text', 'ref', 'targetId', 'pending', 'handoff', 'invalidate', 'data'].includes(key))) throw new Error('账本写入包含未知字段，作者和时间由宿主提供')
  const { invalidate, ...fields } = input
  validateText(input.type, 'type', 128)
  validateText(input.text, 'text')
  for (const flag of [input.pending, input.handoff, invalidate]) {
    if (flag !== undefined && typeof flag !== 'boolean') throw new Error('账本状态标记必须为布尔值')
  }
  if (invalidate && (!input.targetId || input.pending || input.handoff)) throw new Error('失效记录需指定 targetId，不能标记未结或交接')
  if (input.data !== undefined && Buffer.byteLength(JSON.stringify(input.data)) > 8192) throw new Error('账本 data 超过 8 KiB')
  return writeEntry(moduleDir, { ...fields, event: invalidate ? 'invalidate' : 'append' }, caller)
}
