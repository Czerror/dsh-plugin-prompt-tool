import { randomUUID } from 'node:crypto'
import { appendFileSync, lstatSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { ToolExecutionSuccess } from '@deepseek-ai/dsh-tools'
import { ensureDataDirectory, resolveModuleFilePath } from './module-file-path.ts'
import { resolveLedgerPath, SOUL_LEDGER_METADATA_PATH as METADATA_PATH } from './capability-resources.ts'
import { MAX_DATA_FILE_BYTES, readModuleFile } from './module-files.ts'
import { revisionOf as hash, canonicalDirectory, withModuleLock } from './module-write.ts'
import { recorded } from './soul-binding.ts'
import type { ContinuitySource } from './soul-knowledge.ts'

const traceable = ['decision', 'rejection', 'artifact'] as const
export const SOUL_LEDGER_TYPES = ['lead', 'promise', 'fact', 'shelved', 'gain', 'loss', 'persona', 'container', ...traceable, 'invalidate'] as const
const isTraceable = (type: string) => traceable.some(value => value === type)
const details = ['ref', 'feel', 'topic', 'reason', 'revisit', 'location', 'targetId'] as const
type SoulLedgerInput = { type: string; text?: string; '概要'?: string } & Partial<Record<typeof details[number], string>>
export interface SoulLedgerEntry extends Record<string, ToolExecutionSuccess['value']> { t: string; by: string; type: string; '概要': string }
type LedgerRow = SoulLedgerEntry & { id: string }
const originSchema = recorded.omit({ entryId: true, pending: true })
const originOf = (entry: SoulLedgerEntry) => entry.origin as unknown as ContinuitySource | undefined
const boundaryVersion = 1
interface Boundary { version: typeof boundaryVersion; length: number; prefix: string; identity: string }
const ledgerIdentity = (moduleDir: string): string => hash(canonicalDirectory(moduleDir))
interface SoulLedgerItem { id: string; entry: LedgerRow; status: 'open' | 'pending-review' }

function assertOrigin(origin: unknown, author: string): void {
  if (origin === undefined) return
  const source = originSchema.safeParse(origin)
  if (!source.success || source.data.sessionId !== author) throw new Error('账本来源无效或与作者身份不匹配')
}

function assertRevision(type: string, origin: ContinuitySource | undefined, target: LedgerRow | undefined): asserts target is LedgerRow {
  if (!target || !isTraceable(target.type) || !!target.origin !== !!origin
    || (type !== 'invalidate' && (target.type === 'artifact') !== (type === 'artifact'))) throw new Error('账本修订目标不存在、类型或账本来源不匹配')
}

function boundaryOf(moduleDir: string, content: string): Boundary | undefined {
  const stored = readModuleFile(moduleDir, METADATA_PATH).content
  if (!stored && !lstatSync(join(moduleDir, METADATA_PATH), { throwIfNoEntry: false })) return undefined
  const value = JSON.parse(stored) as Boundary
  if (value.version !== boundaryVersion || typeof value.identity !== 'string' || !/^[a-f0-9]{64}$/.test(value.identity) || !Number.isSafeInteger(value.length) || value.length < 0 || value.length > content.length
    || value.prefix !== hash(content.slice(0, value.length))) throw new Error('账本历史分界不匹配，拒绝使用被替换的来源')
  return value
}

function initializeBoundary(moduleDir: string, content: string): void {
  if (boundaryOf(moduleDir, content)) return
  ensureDataDirectory(moduleDir)
  const file = resolveModuleFilePath(moduleDir, METADATA_PATH, ['data'])
  const temporary = file + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temporary, JSON.stringify({ version: boundaryVersion, identity: ledgerIdentity(moduleDir), length: content.length, prefix: hash(content) }), { flag: 'wx' })
    renameSync(temporary, file)
  } finally { rmSync(temporary, { force: true }) }
}

type LedgerProjection = ReturnType<typeof projectLedger>['projection']

export function readSoulLedgerProjection(moduleDir: string): LedgerProjection {
  return structuredClone(ledgerIndex.acquire(moduleDir).projection)
}

function ledgerReader(local: string, boundary?: Boundary) {
  const original = boundary?.identity ?? local
  let prefix = hash(local + ':' + original)
  let storedPrefix = local === original ? undefined : hash(original + ':' + original)
  const references = new Map<string, LedgerRow>()
  let offset = 0
  const entries: LedgerRow[] = []
  const items: SoulLedgerItem[] = []
  const closed = new Set<string>()
  let currentLead: string | undefined
  const consume = (line: string, entry: LedgerRow) => {
    const position = offset
    offset += line.length + 1
    if (entry.type === 'lead') currentLead = entry.by
    if (entry.type === 'close') {
      const target = typeof entry.targetId === 'string' && references.get(entry.targetId)
      if (!target || !!target.origin !== !!entry.origin || !['promise', 'shelved'].includes(target.type) || closed.has(target.id) || !['completed', 'cancelled'].includes(String(entry.outcome)) || !entry['概要'].trim()
        || (entry.by !== currentLead && (target.type === 'promise' || target.by !== entry.by))) throw new Error('账本收口事件无效或未获授权')
      entry.targetId = target.id
      closed.add(target.id)
    }
    const tracked = isTraceable(entry.type)
    if (entry.type === 'invalidate' || (tracked && entry.targetId !== undefined)) {
      const target = typeof entry.targetId === 'string' ? references.get(entry.targetId) : undefined
      assertRevision(entry.type, originOf(entry), target)
      entry.targetId = target.id
    }
    const pending = entry.type === 'promise' || entry.type === 'shelved'
    if (pending) items.push({ id: prefix, entry, status: !boundary || position < boundary.length ? 'pending-review' : 'open' })
    if (pending || tracked) {
      references.set(prefix, entry)
      if (storedPrefix) references.set(storedPrefix, entry)
    }
    entries.push(entry)
  }
  return (content: string, targetId?: string) => {
    let storedTargetId: string | undefined
    const lines = content.slice(offset).split('\n')
    if (!lines.at(-1)) lines.pop()
    for (const line of lines) {
      prefix = hash(prefix + ':' + line)
      if (storedPrefix) storedPrefix = hash(storedPrefix + ':' + line)
      if (!line.trim()) { offset += line.length + 1; continue }
      consume(line, { ...parseRow(line, entries.length), id: prefix })
      if (targetId === prefix) storedTargetId = storedPrefix
    }
    const pending = items.filter(item => !closed.has(item.id))
    const open = pending.filter(item => item.status === 'open').length
    const projection = { revision: hash(content), initialized: !!boundary, total: entries.length, entries, items: pending, open, pendingReview: pending.length - open,
      pendingVersion: hash(JSON.stringify(pending.map(item => [item.id, item.status]))), lead: entries.findLast(entry => entry.type === 'lead') }
    return { projection, storedTargetId }
  }
}

function projectLedger(moduleDir: string, content: string, targetId?: string) {
  return ledgerReader(ledgerIdentity(moduleDir), boundaryOf(moduleDir, content))(content, targetId)
}

export function closeSoulLedger(moduleDir: string, input: { targetId: string; outcome: string; reason: string; ref?: string }, caller: { sessionId: string | undefined; signal?: AbortSignal; origin?: ContinuitySource; authorizedIds?: () => ReadonlySet<string> }): { entry: SoulLedgerEntry } {
  if (!caller.sessionId?.trim()) throw new Error('账本写入需要真实会话身份')
  assertOrigin(caller.origin, caller.sessionId)
  if (Object.keys(input).some(key => !['targetId', 'outcome', 'reason', 'ref'].includes(key))) throw new Error('收口包含未知字段')
  if (typeof input.targetId !== 'string' || !/^[a-f0-9]{64}$/.test(input.targetId)) throw new Error('账本引用无效')
  if (!['completed', 'cancelled'].includes(input.outcome)) throw new Error('收口结果必须为 completed 或 cancelled')
  if (typeof input.reason !== 'string' || !input.reason.trim() || Buffer.byteLength(input.reason) > 8192) throw new Error('收口依据必须为非空且不超过 8 KiB')
  if (input.ref !== undefined && (typeof input.ref !== 'string' || Buffer.byteLength(input.ref) > 8192)) throw new Error('收口 ref 超过 8 KiB')
  return withModuleLock(dirname(moduleDir), basename(moduleDir), () => {
    caller.signal?.throwIfAborted()
    const path = resolveLedgerPath(moduleDir)
    const previous = readModuleFile(moduleDir, path).content
    const { projection, storedTargetId } = projectLedger(moduleDir, previous, input.targetId)
    const target = projection.entries.find(entry => entry.id === input.targetId)
    const allowed = caller.authorizedIds?.()
    if (caller.origin && !allowed?.has(input.targetId)) throw new Error('收口目标来源已撤权')
    if (!target || !!target.origin !== !!caller.origin || !['promise', 'shelved'].includes(target.type)) throw new Error('账本引用不存在或不是可收口事项')
    if (projection.lead?.by !== caller.sessionId && (target.type === 'promise' || target.by !== caller.sessionId)) throw new Error('只有当前主导可收口 promise；shelved 允许原作者或当前主导')
    const existing = projection.entries.find(entry => entry.type === 'close' && entry.targetId === input.targetId)
    if (existing) {
      if (caller.origin && !allowed?.has(existing.id)) throw new Error('原收口记录未获授权')
      if (existing.outcome !== input.outcome) throw new Error('事项已收口，不能更改结果')
      const { id: _id, ...entry } = existing
      return { entry: entry as SoulLedgerEntry }
    }
    const entry: SoulLedgerEntry = { t: new Date().toISOString(), by: caller.sessionId!, type: 'close', '概要': input.reason, targetId: input.targetId, outcome: input.outcome, ...(caller.origin ? { origin: { ...caller.origin } } : {}), ...(input.ref === undefined ? {} : { ref: input.ref }) }
    persistEntry(moduleDir, path, previous, storedTargetId ? { ...entry, targetId: storedTargetId } : entry, caller.signal)
    return { entry }
  })
}

function persistEntry(moduleDir: string, path: string, previous: string, entry: SoulLedgerEntry, signal?: AbortSignal): void {
  const line = (previous.length > 0 && !previous.endsWith('\n') ? '\n' : '') + JSON.stringify(entry) + '\n'
  if (Buffer.byteLength(previous) + Buffer.byteLength(line) > MAX_DATA_FILE_BYTES) throw new Error('账本超过 8 MiB')
  initializeBoundary(moduleDir, previous)
  if (path !== resolveLedgerPath(moduleDir)) throw new Error('账本路径已变化，请重新读取')
  const file = resolveModuleFilePath(moduleDir, path, ['data'])
  signal?.throwIfAborted()
  appendFileSync(file, line, 'utf8')
}

function parseRow(line: string, index: number): SoulLedgerEntry {
  const row: unknown = JSON.parse(line)
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`账本第 ${index + 1} 行不是对象`)
  const value = row as Record<string, unknown>
  if (typeof value.by !== 'string' || typeof value.type !== 'string' || typeof value.t !== 'string' || typeof value['概要'] !== 'string') throw new Error(`账本第 ${index + 1} 行缺少有效身份或概要`)
  assertOrigin(value.origin, value.by)
  return value as SoulLedgerEntry
}

interface LedgerQuery { limit?: number; type?: string; view?: string; cursor?: string; query?: string; targetId?: string }

const searchFields = (row: LedgerRow) => [row.topic, row['概要'], row.ref, row.reason, row.revisit, row.location]
  .filter((value): value is string => typeof value === 'string').map(value => value.toLowerCase())

function createLedgerIndex() {
  type Entry = {
    content: string; stamp: string; read: ReturnType<typeof ledgerReader>; projection: LedgerProjection
    fields: Map<string, { row: LedgerRow; terms: string[]; revisions: LedgerRow[] }>
    origins: Map<string, ContinuitySource | undefined>; bytes: number
  }
  const cache = new Map<string, Entry>()
  function acquire(moduleDir: string) {
    const local = ledgerIdentity(moduleDir), path = resolveLedgerPath(moduleDir)
    const content = readModuleFile(moduleDir, path).content, boundary = boundaryOf(moduleDir, content)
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
      const { projection } = read(content)
      for (let i = fields.size; i < projection.entries.length; i++) {
        const row = projection.entries[i]!
        fields.set(row.id, { row, terms: searchFields(row), revisions: [] })
        if (typeof row.targetId === 'string') fields.get(row.targetId)?.revisions.push(row)
        origins.set(row.id, originOf(row))
      }
      entry = { read, content, fields, origins, projection, stamp, bytes: Buffer.byteLength(content) * 2 + fields.size * 512 }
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
  return JSON.stringify([path, ...[path, METADATA_PATH].map(file => {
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
    origins: origins as ReadonlyMap<string, ContinuitySource | undefined>,
    find(allowed: ReadonlySet<string>, query?: string, targetId?: string) {
      return findLedgerEntries(index, allowed, query, targetId)
    },
    entry(id: string): Readonly<LedgerRow> | undefined { return fields.get(id)?.row },
    current(id: string, allowed: ReadonlySet<string>) {
      const item = fields.get(id)
      return !!item && isCurrent(item, allowed)
    },
  }
}

function isCurrent(item: { row: LedgerRow; revisions: LedgerRow[] }, allowed: ReadonlySet<string>) {
  return item.row.type !== 'invalidate' && !item.revisions.some(revision => allowed.has(revision.id))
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
      if (pending?.has(row.id) || row.type === 'container') hits.push(row)
      continue
    }
    const item = fields.get(row.id)!
    if (!isCurrent(item, allowed)) continue
    if (item.terms.some(value => value.includes(query))) hits.push(row)
  }
  return hits
}

function visibleHistory(rows: LedgerRow[], allowedIds?: ReadonlySet<string>): LedgerRow[] {
  const visible = (allowedIds ? rows.filter(row => allowedIds.has(row.id)) : rows).map(row => ({ ...row }))
  const byId = new Map<string, LedgerRow>()
  for (const row of visible) {
    if (isTraceable(row.type)) {
      delete row.supersededBy
      delete row.invalidatedBy
      byId.set(row.id, row)
    } else if (row.type !== 'invalidate') continue
    if (typeof row.targetId !== 'string') continue
    const target = byId.get(row.targetId)
    if (!target) delete row.targetId
    else if (row.type === 'invalidate') target.invalidatedBy = row.id
    else target.supersededBy = row.id
  }
  return visible
}

export function readSoulLedger(moduleDir: string, options: LedgerQuery = {}, allowedIds?: ReadonlySet<string>): { entries: SoulLedgerEntry[]; total: number; nextCursor?: string; initialized: boolean; revision: string } {
  const limit = options.limit ?? 30
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('账本读取 limit 必须为 1–100')
  if (options.type !== undefined && ![...SOUL_LEDGER_TYPES, 'close'].includes(options.type)) throw new Error('未知账本类型')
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

export function appendSoulLedger(moduleDir: string, input: SoulLedgerInput, caller: { sessionId: string | undefined; signal?: AbortSignal; origin?: ContinuitySource; authorizedIds?: () => ReadonlySet<string> }): { entry: SoulLedgerEntry } {
  if (!caller.sessionId?.trim()) throw new Error('账本写入需要真实会话身份')
  assertOrigin(caller.origin, caller.sessionId)
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['type', 'text', '概要', ...details].includes(key))) throw new Error('账本写入包含未知字段，作者和时间由宿主提供')
  if (!SOUL_LEDGER_TYPES.some(type => type === input.type)) throw new Error('未知账本类型')
  if ((input.text !== undefined) === (input['概要'] !== undefined)) throw new Error('账本写入需要 text 或 概要 之一')
  const summary = input['概要'] ?? input.text
  if (typeof summary !== 'string' || !summary.trim() || Buffer.byteLength(summary) > 8192) throw new Error('账本概要必须为非空且不超过 8 KiB 的字符串')
  for (const key of details) {
    if (input[key] !== undefined && (typeof input[key] !== 'string' || Buffer.byteLength(input[key]) > 8192)) throw new Error(`账本 ${key} 必须为不超过 8 KiB 的字符串`)
  }
  const tracked = isTraceable(input.type)
  if (tracked ? !input.topic?.trim() : input.topic !== undefined) throw new Error('决定、否决和成果需填 topic，其他类型不能填写')
  if ((tracked || input.type === 'invalidate') && !input.ref?.trim()) throw new Error('决定、否决、成果和失效记录必须填写 ref 出处')
  if (input.type === 'rejection' ? !input.reason?.trim() || input.revisit?.trim() === '' : input.reason !== undefined || input.revisit !== undefined) throw new Error('否决需填 reason，可选填 revisit，其他类型不能填写')
  if (input.type === 'artifact' ? !input.location?.trim() : input.location !== undefined) throw new Error('成果需填 location，其他类型不能填写')
  if (input.type === 'invalidate' && !input.targetId) throw new Error('失效记录需要 targetId')
  if (input.targetId !== undefined && ((!tracked && input.type !== 'invalidate') || !/^[a-f0-9]{64}$/.test(input.targetId))) throw new Error('账本修订引用无效')
  return withModuleLock(dirname(moduleDir), basename(moduleDir), () => {
    caller.signal?.throwIfAborted()
    const path = resolveLedgerPath(moduleDir)
    const previous = readModuleFile(moduleDir, path).content
    const { projection: { entries: rows }, storedTargetId } = projectLedger(moduleDir, previous, input.targetId)
    const { origin } = caller
    const existing = origin && rows.find(row => originOf(row)?.operation === origin.operation)
    const allowed = input.targetId || existing ? caller.authorizedIds?.() : undefined
    if (input.targetId) {
      const target = rows.find(row => row.id === input.targetId && (!origin || allowed?.has(row.id)))
      assertRevision(input.type, origin, target)
    }
    if (existing) {
      const source = originOf(existing)
      if (!source || (source.sourceId !== origin.sourceId && !allowed?.has(existing.id))) throw new Error('原账本操作来源未获授权')
      if (existing.by !== caller.sessionId || existing.type !== input.type || existing['概要'] !== summary || details.some(key => existing[key] !== input[key])) throw new Error('同一账本操作身份不能替换内容')
      return { entry: existing }
    }
    if (input.targetId && rows.some(row => row.targetId === input.targetId && (isTraceable(row.type) || row.type === 'invalidate'))) throw new Error('账本修订目标不可用，请重新核对')
    if (input.type === 'promise' && rows.findLast(row => row.type === 'lead')?.by !== caller.sessionId) throw new Error('只有最后一条 lead 署名的主导会话可以写 promise')
    const { text: _text, ...fields } = input
    const entry: SoulLedgerEntry = { ...fields, t: new Date().toISOString(), by: caller.sessionId!, '概要': summary, ...(caller.origin ? { origin: { ...caller.origin } } : {}) }
    persistEntry(moduleDir, path, previous, storedTargetId ? { ...entry, targetId: storedTargetId } : entry, caller.signal)
    return { entry }
  })
}
