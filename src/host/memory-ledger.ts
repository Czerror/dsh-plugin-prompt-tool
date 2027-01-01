import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import { appendFileSync, lstatSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { ToolExecutionSuccess } from '@deepseek-ai/dsh-tools'
import { ensureDataDirectory, resolveModuleFilePath } from './module-file-path.ts'
import { resolveLedgerPath, ledgerMetadataPath } from './capability-resources.ts'
import { MAX_DATA_FILE_BYTES, readModuleFile } from './module-files.ts'
import { revisionOf as hash, canonicalDirectory, withModuleLock } from './module-write.ts'
import { recorded } from './memory-storage.ts'
import type { ContinuitySource } from './memory-knowledge.ts'

type LedgerCaller = { sessionId: string | undefined; signal?: AbortSignal; origin?: ContinuitySource; visibleIds?: () => ReadonlySet<string> }
type MemoryLedgerInput = {
  type: string; text?: string; '概要'?: string; data?: ToolExecutionSuccess['value']; ref?: string
  pending?: boolean; handoff?: boolean; targetId?: string; invalidate?: boolean
}
export interface MemoryLedgerEntry extends Record<string, ToolExecutionSuccess['value']> { t: string; by: string; type: string; '概要': string }
type LedgerRow = MemoryLedgerEntry & { id: string }
const originSchema = recorded.omit({ entryId: true, pending: true })
const originOf = (entry: MemoryLedgerEntry) => entry.origin as unknown as ContinuitySource | undefined
const boundaryVersion = 1
interface Boundary { version: typeof boundaryVersion; length: number; prefix: string; identity: string }
const ledgerIdentity = (moduleDir: string): string => hash(canonicalDirectory(moduleDir))
interface MemoryLedgerItem { id: string; entry: LedgerRow; status: 'open' | 'pending-review' }

function assertOrigin(origin: unknown, author: string): void {
  if (origin === undefined) return
  const source = originSchema.safeParse(origin)
  if (!source.success || source.data.sessionId !== author) throw new Error('账本来源无效或与作者身份不匹配')
}

function boundaryOf(moduleDir: string, path: string, content: string): Boundary | undefined {
  const metadataPath = ledgerMetadataPath(path)
  const stored = readModuleFile(moduleDir, metadataPath).content
  if (!stored && !lstatSync(join(moduleDir, metadataPath), { throwIfNoEntry: false })) return undefined
  const value = JSON.parse(stored) as Boundary
  if (value.version !== boundaryVersion || typeof value.identity !== 'string' || !/^[a-f0-9]{64}$/.test(value.identity) || !Number.isSafeInteger(value.length) || value.length < 0 || value.length > content.length
    || value.prefix !== hash(content.slice(0, value.length))) throw new Error('账本历史分界不匹配，拒绝使用被替换的来源')
  return value
}

function initializeBoundary(moduleDir: string, path: string, content: string): void {
  if (boundaryOf(moduleDir, path, content)) return
  ensureDataDirectory(moduleDir)
  const file = resolveModuleFilePath(moduleDir, ledgerMetadataPath(path), ['data'])
  const temporary = file + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temporary, JSON.stringify({ version: boundaryVersion, identity: ledgerIdentity(moduleDir), length: content.length, prefix: hash(content) }), { flag: 'wx' })
    renameSync(temporary, file)
  } finally { rmSync(temporary, { force: true }) }
}

type LedgerProjection = ReturnType<ReturnType<typeof ledgerReader>>['projection']

export function readMemoryLedgerProjection(moduleDir: string): LedgerProjection {
  return structuredClone(ledgerIndex.acquire(moduleDir).projection)
}

function pendingFacts(items: MemoryLedgerItem[]) {
  const open = items.filter(item => item.status === 'open').length
  return { open, pendingReview: items.length - open, pendingVersion: hash(JSON.stringify(items.map(item => [item.id, item.status]))) }
}

function ledgerReader(local: string, boundary?: Boundary) {
  const original = boundary?.identity ?? local
  let prefix = hash(local + ':' + original)
  let storedPrefix = local === original ? undefined : hash(original + ':' + original)
  const references = new Map<string, LedgerRow>()
  let offset = 0
  const entries: LedgerRow[] = []
  const items: MemoryLedgerItem[] = []
  const closed = new Set<string>()
  const consume = (line: string, entry: LedgerRow) => {
    const position = offset
    offset += line.length + 1
    if (entry.targetId !== undefined) {
      const target = typeof entry.targetId === 'string' && references.get(entry.targetId)
      if (!target || closed.has(target.id) || (entry.event === 'close' && !target.pending)) throw new Error('账本修订或收口目标无效')
      entry.targetId = target.id
      closed.add(target.id)
    } else if (entry.event !== 'append') throw new Error('账本事件缺少目标')
    if (entry.pending) items.push({ id: prefix, entry, status: !boundary || position < boundary.length ? 'pending-review' : 'open' })
    if (entry.event === 'append') {
      references.set(prefix, entry)
      if (storedPrefix) references.set(storedPrefix, entry)
    }
    entries.push(entry)
  }
  const storedIds = new Map<string, string>()
  return (content: string) => {
    const lines = content.slice(offset).split('\n')
    if (!lines.at(-1)) lines.pop()
    for (const line of lines) {
      prefix = hash(prefix + ':' + line)
      if (storedPrefix) storedPrefix = hash(storedPrefix + ':' + line)
      if (!line.trim()) { offset += line.length + 1; continue }
      consume(line, { ...parseRow(line, entries.length), id: prefix })
      if (storedPrefix) storedIds.set(prefix, storedPrefix)
    }
    const pending = items.filter(item => !closed.has(item.id))
    const projection = { revision: hash(content), initialized: !!boundary, total: entries.length, entries, items: pending, ...pendingFacts(pending) }
    return { projection, storedIds }
  }
}

function persistEntry(moduleDir: string, path: string, previous: string, entry: MemoryLedgerEntry, signal?: AbortSignal): void {
  const line = (previous.length > 0 && !previous.endsWith('\n') ? '\n' : '') + JSON.stringify(entry) + '\n'
  if (Buffer.byteLength(previous) + Buffer.byteLength(line) > MAX_DATA_FILE_BYTES) throw new Error('账本超过 8 MiB')
  initializeBoundary(moduleDir, path, previous)
  if (path !== resolveLedgerPath(moduleDir)) throw new Error('账本路径已变化，请重新读取')
  const file = resolveModuleFilePath(moduleDir, path, ['data'])
  signal?.throwIfAborted()
  appendFileSync(file, line, 'utf8')
}

function parseRow(line: string, index: number): MemoryLedgerEntry {
  const row: unknown = JSON.parse(line)
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`账本第 ${index + 1} 行不是对象`)
  const value = row as Record<string, unknown>
  if (typeof value.by !== 'string' || typeof value.type !== 'string' || typeof value.t !== 'string' || typeof value['概要'] !== 'string') throw new Error(`账本第 ${index + 1} 行缺少有效身份或概要`)
  assertOrigin(value.origin, value.by)
  // 旧行没有 event。新行的分类完全由模块定义，不再借分类推断状态。
  if (value.event === undefined) {
    value.event = value.type === 'close' || value.type === 'invalidate' ? value.type : 'append'
    if (value.type === 'promise' || value.type === 'shelved') value.pending = true
    if (value.type === 'container') value.handoff = true
  }
  if (!['append', 'close', 'invalidate'].includes(String(value.event))) throw new Error('账本事件无效')
  return value as MemoryLedgerEntry
}

interface LedgerQuery { limit?: number; type?: string; view?: string; cursor?: string; query?: string; targetId?: string }

const searchFields = (row: LedgerRow) => [row.topic, row['概要'], row.ref, row.reason, row.revisit, row.location, row.type, row.outcome, JSON.stringify(row.data)]
  .filter((value): value is string => typeof value === 'string').map(value => value.toLowerCase())

function createLedgerIndex() {
  type Entry = {
    path: string; storedIds: Map<string, string>; content: string; stamp: string; read: ReturnType<typeof ledgerReader>; projection: LedgerProjection
    fields: Map<string, { row: LedgerRow; terms: string[]; revisions: LedgerRow[] }>
    origins: Map<string, ContinuitySource | undefined>; bytes: number
  }
  const cache = new Map<string, Entry>()
  function acquire(moduleDir: string) {
    const local = ledgerIdentity(moduleDir), path = resolveLedgerPath(moduleDir)
    const content = readModuleFile(moduleDir, path).content, boundary = boundaryOf(moduleDir, path, content)
    const stamp = JSON.stringify([path, boundary])
    let previous = cache.get(local)
    cache.delete(local)
    if (previous && (previous.stamp !== stamp || !content.startsWith(previous.content)
      || (content !== previous.content && !previous.content.endsWith('\n')))) previous = undefined
    let entry = previous
    if (entry?.content !== content) {
      const read = previous?.read ?? ledgerReader(local, boundary)
      const fields: Entry['fields'] = previous?.fields ?? new Map()
      const origins = previous?.origins ?? new Map<string, ContinuitySource | undefined>()
      const { projection, storedIds } = read(content)
      for (let i = fields.size; i < projection.entries.length; i++) {
        const row = projection.entries[i]!
        fields.set(row.id, { row, terms: searchFields(row), revisions: [] })
        if (typeof row.targetId === 'string') fields.get(row.targetId)?.revisions.push(row)
        origins.set(row.id, originOf(row))
      }
      entry = { read, content, path, storedIds, fields, origins, projection, stamp, bytes: Buffer.byteLength(content) * 2 + fields.size * 512 }
    }
    cache.set(local, entry)
    let bytes = [...cache.values()].reduce((sum, value) => sum + value.bytes, 0)
    for (const [key, value] of cache) {
      if (cache.size <= 4 && bytes <= 32 * 1024 * 1024) break
      cache.delete(key)
      bytes -= value.bytes
    }
    return entry
  }
  return { acquire, clear: () => cache.clear() }
}

const ledgerIndex = createLedgerIndex()
export const clearLedgerIndex = ledgerIndex.clear
export function ledgerVersion(moduleDir: string) {
  const path = resolveLedgerPath(moduleDir)
  return JSON.stringify([path, ...[path, ledgerMetadataPath(path)].map(file => {
    const stat = lstatSync(join(moduleDir, file), { throwIfNoEntry: false, bigint: true })
    if (!stat) return null
    if (!stat.isFile()) throw new Error('账本版本不可用')
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String)
  })])
}
export function readLedgerIndex(moduleDir: string) {
  const index = ledgerIndex.acquire(moduleDir)
  const { origins, fields } = index
  return {
    overview(included: (origin?: ContinuitySource) => boolean) {
      const { initialized, revision, items } = index.projection
      const pending = items.filter(item => included(origins.get(item.id)))
      let total = 0
      for (const origin of origins.values()) if (included(origin)) total++
      return { initialized, revision, total, ...pendingFacts(pending),
        items: pending.map(({ id, entry, status }) => ({ id, status, summary: entry['概要'] })) }
    },
    origins: origins as ReadonlyMap<string, ContinuitySource | undefined>,
    find(allowed: ReadonlySet<string>, query?: string, targetId?: string) {
      return findLedgerEntries(index, allowed, query, targetId)
    },
    entry(id: string): Readonly<LedgerRow> | undefined { return fields.get(id)?.row },
    current(id: string) {
      const item = fields.get(id)
      return !!item && isCurrent(item)
    },
  }
}

function isCurrent(item: { row: LedgerRow; revisions: LedgerRow[] }) {
  return item.row.event !== 'invalidate' && !item.revisions.length
}

function findLedgerEntries(index: ReturnType<typeof ledgerIndex.acquire>, allowed: ReadonlySet<string>, query?: string, targetId?: string) {
  const { projection, fields } = index
  if (targetId) {
    const item = fields.get(targetId)
    if (!item || !allowed.has(targetId)) return []
    const parent = typeof item.row.targetId === 'string' ? fields.get(item.row.targetId) : undefined
    return visibleHistory([...(parent ? [parent.row] : []), item.row, ...item.revisions], allowed).filter(row => row.id === targetId)
  }
  const pending = !query && !targetId ? new Set(projection.items.map(row => row.id)) : undefined
  const hits: LedgerRow[] = []
  for (let i = projection.entries.length - 1; i >= 0; i--) {
    const row = projection.entries[i]!
    if (!allowed.has(row.id)) continue
    if (!query) {
      if ((pending?.has(row.id) || row.handoff) && isCurrent(fields.get(row.id)!)) hits.push(row)
      continue
    }
    const item = fields.get(row.id)!
    if (!isCurrent(item)) continue
    if (item.terms.some(value => value.includes(query))) hits.push(row)
  }
  return hits
}

function visibleHistory(rows: LedgerRow[], allowedIds?: ReadonlySet<string>): LedgerRow[] {
  const visible = (allowedIds ? rows.filter(row => allowedIds.has(row.id)) : rows).map(row => ({ ...row }))
  const byId = new Map<string, LedgerRow>()
  for (const row of visible) {
    delete row.supersededBy
    delete row.invalidatedBy
    delete row.closedBy
    byId.set(row.id, row)
    if (typeof row.targetId !== 'string') continue
    const target = byId.get(row.targetId)
    if (!target) delete row.targetId
    else if (row.event === 'close') target.closedBy = row.id
    else if (row.event === 'invalidate') target.invalidatedBy = row.id
    else target.supersededBy = row.id
  }
  return visible
}

export function readMemoryLedger(moduleDir: string, options: LedgerQuery = {}, allowedIds?: ReadonlySet<string>): { entries: MemoryLedgerEntry[]; total: number; nextCursor?: string; initialized: boolean; revision: string } {
  const limit = options.limit ?? 30
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('账本读取 limit 必须为 1–100')
  if (options.type !== undefined && !options.type.trim()) throw new Error('未知账本类型')
  const view = options.view ?? 'history'
  if (!['history', 'pending', 'open', 'pending-review'].includes(view)) throw new Error('未知账本视图')
  if (options.query !== undefined && (typeof options.query !== 'string' || !options.query.trim() || Buffer.byteLength(options.query) > 8192)) throw new Error('账本 query 必须非空且不超过 8 KiB')
  if (options.targetId !== undefined && (typeof options.targetId !== 'string' || !/^[a-f0-9]{64}$/.test(options.targetId))) throw new Error('账本引用无效')
  const query = options.query?.trim().toLowerCase()
  const { projection, fields } = ledgerIndex.acquire(moduleDir)
  const history = view === 'history'
  const visible = history ? visibleHistory(projection.entries, allowedIds) : projection.items
    .filter(item => (view === 'pending' || item.status === view) && (!allowedIds || allowedIds.has(item.id))).map(item => item.entry)
  const rows = visible.filter(row => (!options.type || row.type === options.type) && (!options.targetId || row.id === options.targetId)
    && (!query || fields.get(row.id)?.terms.some(value => value.includes(query))))
  const revision = allowedIds ? hash(JSON.stringify(visible.map(row => row.id))) : projection.revision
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
  const entries = rows.slice(start, history ? offset : offset + limit)
  if (Buffer.byteLength(JSON.stringify(entries)) > 64 * 1024) throw new Error('账本读取结果超过 64 KiB，请降低 limit')
  const next = history ? start : offset + limit
  const nextCursor = next > 0 && next < rows.length ? Buffer.from(JSON.stringify({ revision, filter, offset: next })).toString('base64url') : undefined
  return { entries: structuredClone(entries), total: rows.length, initialized: projection.initialized, revision, ...(nextCursor ? { nextCursor } : {}) }
}

function validateText(value: unknown, field: string, limit = 8192): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > limit) throw new Error(`账本 ${field} 必须非空且不超过 ${limit} 字节`)
}

function writeEntry(moduleDir: string, fields: Omit<MemoryLedgerEntry, 'by' | 't'> & { type: string; '概要': string }, caller: LedgerCaller): { entry: MemoryLedgerEntry } {
  const { sessionId, origin, signal } = caller
  if (!sessionId?.trim()) throw new Error('账本写入需要真实会话身份')
  assertOrigin(origin, sessionId)
  const { targetId } = fields
  if (targetId !== undefined && (typeof targetId !== 'string' || !/^[a-f0-9]{64}$/.test(targetId))) throw new Error('账本引用无效')
  if (fields.ref !== undefined) validateText(fields.ref, 'ref')
  return withModuleLock(dirname(moduleDir), basename(moduleDir), () => {
    signal?.throwIfAborted()
    const ledger = ledgerIndex.acquire(moduleDir)
    const existing = origin && ledger.projection.entries.find(row => originOf(row)?.operation === origin.operation)
    const visible = targetId || existing ? caller.visibleIds?.() : undefined
    if (existing) {
      const { id, by, t: _time, origin: _source, ...saved } = existing
      if (by !== sessionId || (visible && !visible.has(id)) || !isDeepStrictEqual(saved, fields)) throw new Error('同一账本操作不能替换内容或读取不可用来源')
      return { entry: structuredClone(existing) }
    }
    if (targetId) {
      const target = ledger.fields.get(targetId)
      if (!target || target.row.event !== 'append' || (visible && !visible.has(targetId))) throw new Error('账本修订目标不可用')
      if (fields.event === 'close' && !target.row.pending) throw new Error('仅未结事项可收口')
      const revision = target.revisions[0]
      if (revision) {
        const { id, ...entry } = revision
        if (fields.event === 'close' && entry.event === 'close' && entry.outcome === fields.outcome && (!visible || visible.has(id))) return { entry: structuredClone(entry) }
        throw new Error('账本目标已修订或收口，请重新核对')
      }
    }
    const entry: MemoryLedgerEntry = { ...fields, t: new Date().toISOString(), by: sessionId, ...(origin ? { origin: { ...origin } } : {}) }
    const storedTargetId = targetId && ledger.storedIds.get(targetId)
    persistEntry(moduleDir, ledger.path, ledger.content, storedTargetId ? { ...entry, targetId: storedTargetId } : entry, signal)
    return { entry }
  })
}

export function closeMemoryLedger(moduleDir: string, input: { targetId: string; outcome: string; reason: string; ref?: string }, caller: LedgerCaller) {
  if (Object.keys(input).some(key => !['targetId', 'outcome', 'reason', 'ref'].includes(key))) throw new Error('收口包含未知字段')
  validateText(input.reason, 'reason')
  validateText(input.outcome, 'outcome')
  validateText(input.targetId, 'targetId')
  const { reason, ...fields } = input
  return writeEntry(moduleDir, { ...fields, event: 'close', type: 'close', '概要': reason }, caller)
}

export function appendMemoryLedger(moduleDir: string, input: MemoryLedgerInput, caller: LedgerCaller) {
  if (Object.keys(input).some(key => !['type', 'text', '概要', 'ref', 'targetId', 'pending', 'handoff', 'invalidate', 'data'].includes(key))) throw new Error('账本写入包含未知字段，作者和时间由宿主提供')
  const { text, '概要': summary = text, invalidate, ...fields } = input
  validateText(input.type, 'type', 128)
  validateText(summary, 'text')
  if (text !== undefined && input['概要'] !== undefined) throw new Error('账本写入只接受 text 或 概要 之一')
  for (const flag of [input.pending, input.handoff, invalidate]) {
    if (flag !== undefined && typeof flag !== 'boolean') throw new Error('账本状态标记必须为布尔值')
  }
  if (invalidate && (!input.targetId || input.pending || input.handoff)) throw new Error('失效记录需指定 targetId，不能标记未结或交接')
  if (input.data !== undefined && Buffer.byteLength(JSON.stringify(input.data)) > 8192) throw new Error('账本 data 超过 8 KiB')
  return writeEntry(moduleDir, { ...fields, event: invalidate ? 'invalidate' : 'append', '概要': summary }, caller)
}
