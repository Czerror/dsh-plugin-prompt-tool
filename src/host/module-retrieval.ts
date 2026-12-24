import { revisionOf as digest } from './module-write.ts'
import { lstatSync, readdirSync } from 'node:fs'
import { basename } from 'node:path'
import { readModuleFile } from './module-files.ts'
import { resolveModuleReadPath } from './module-file-path.ts'
import { modulePathExists } from './module-install.ts'
import { declaredResourcePath, isProtectedDataPath, isTimelineSource } from './capability-resources.ts'
import { findModuleDir, packageModulesDir } from './module-dirs.ts'
import { MAX_ASSET_BYTES, MAX_ASSET_FILES } from '../shared/asset-transfer.ts'
import { makeSessionReference, sessionReferenceText, MAX_REFERENCE_CHARS } from '../engine/retrieval-reference.ts'
import type { RetrievalEvent, SessionReference } from '../engine/retrieval-reference.ts'
import { MODULE_TOOL_NAMES } from '../shared/capabilities/module-configuration.ts'

export interface KnowledgeDocument { kind: 'knowledge'; moduleId: string; root: string; path: string; scope: string; sourceId: string; revision: string; content: string }
export interface RetrievalSession { id: string; snapshotEvents: () => readonly RetrievalEvent[] }
export type LoadRetrievalSession = (id: string, signal?: AbortSignal) => Promise<RetrievalSession | undefined>
interface RetrievalScope { moduleId: string; dir: string; paths: readonly string[]; sessions?: readonly string[]; session?: RetrievalSession; synonymsFile?: string; knowledge?: readonly KnowledgeDocument[]; fileAllowed?: (path: string) => boolean; eventAllowed?: (id: string, event: RetrievalEvent) => boolean; record?: (id: string) => { sessionId: string; seq: number; version: string } | undefined }
type FileReference = { kind: 'file'; moduleId: string; path: string; revision: string; start: number; end: number }
type KnowledgeReference = Omit<KnowledgeDocument, 'content'> & { start: number; end: number }
type SearchReference = FileReference | SessionReference | KnowledgeReference
export type RetrievalReference = SearchReference | { kind: 'ledger'; moduleId: string; sessionId: string; targetId: string }
type RetrievalHit = { reference: SearchReference; content: string; match?: 'exact' | 'normalized' | 'synonym'; time?: string | null; timeState?: 'known' | 'unknown' }
interface RetrievalQuery { query?: string; mode?: 'search' | 'timeline'; since?: string; until?: string; limit?: number; cursor?: string }
const MAX_CHUNK = MAX_REFERENCE_CHARS
type EventData = { id?: string; text?: string; source?: { kind?: string; callId?: string }; content?: Array<{ type: string; text?: string }>; message?: EventData; callId?: string; name?: string; arguments?: string; toolCallId?: string }
const eventData = (event: RetrievalEvent): EventData => (event as RetrievalEvent & { data?: EventData }).data ?? {}
export const isRetrievalUserEvent = (event: RetrievalEvent): boolean => event.type === 'user/message' && eventData(event).source?.kind === 'user'
const eventRevisions = new WeakMap<RetrievalEvent, string>()
const MAX_RETRIEVAL_PROJECTION_CACHE_BYTES = 24 * 1024 * 1024
const DERIVED_HISTORY_TOOLS = new Set<string>([
  ...Object.values(MODULE_TOOL_NAMES),
  'module_rules_read', 'module_rules_edit', 'module_file_read', 'module_file_append',
  'module_search', 'module_open', 'soul_state', 'module_variables',
])
export function retrievalEventRevision(event: RetrievalEvent): string {
  let revision = eventRevisions.get(event)
  if (!revision) { revision = digest(JSON.stringify(event)); eventRevisions.set(event, revision) }
  return revision
}
export function createRetrievalEventProjection(legacyUserText = false) {
  let previous: readonly RetrievalEvent[] = [], contentBytes = 0
  let bySeq = new Map<number, RetrievalEvent>(), contents = new Map<number, string>(), calls = new Map<string, { name: string; derived: boolean }>()
  return (events: readonly RetrievalEvent[]) => {
    if (events !== previous) {
      const append = events.length >= previous.length && previous.every((event, index) => events[index] === event)
      if (!append) { bySeq = new Map(); contents = new Map(); calls = new Map(); contentBytes = 0 }
      for (let i = append ? previous.length : 0; i < events.length; i++) {
        const event = events[i]!, data = eventData(event), message = event.type === 'user/message' ? data : data.message
        bySeq.set(event.seq, event)
        if (event.type === 'tool/call' && typeof data.callId === 'string' && typeof data.name === 'string') {
          const derived = DERIVED_HISTORY_TOOLS.has(data.name)
          calls.set(data.callId, { name: data.name, derived })
        }
        if (!['user/message', 'assistant/message', 'tool/result'].includes(event.type) || !message || ['runtime-context', 'system-prompt', 'plugin'].includes(message.source?.kind ?? '')) continue
        if (event.type === 'user/message' && !['user', 'agent-message'].includes(message.source?.kind ?? '') && !(legacyUserText && !message.source && typeof message.text === 'string')) continue
        if (event.type === 'assistant/message' && message.source?.kind !== 'model') continue
        const call = event.type === 'tool/result' ? calls.get(message.source?.callId ?? message.toolCallId ?? '') : undefined
        if (event.type === 'tool/result' && (!call || call.derived)) continue
        const content = message.content?.filter(block => block.type === 'text' && typeof block.text === 'string').map(block => ({ type: 'text', text: block.text! })) ?? (legacyUserText && typeof message.text === 'string' ? [{ type: 'text', text: message.text }] : [])
        if (!content.length && !(event.type === 'user/message' && message.source?.kind === 'user')) continue
        const source = event.type === 'tool/result' ? { kind: 'tool', callId: message.source?.callId ?? message.toolCallId, name: call!.name } : { kind: message.source?.kind ?? (event.type === 'assistant/message' ? 'model' : 'unknown') }
        const projected = JSON.stringify({ seq: event.seq, type: event.type, ...(event.time === undefined ? {} : { time: event.time }), source, content })
        contents.set(event.seq, projected)
        contentBytes += Buffer.byteLength(projected)
      }
      previous = events
    }
    return { bySeq, contents, contentBytes }
  }
}
function knowledgeContent(scope: RetrievalScope, reference: KnowledgeReference): string {
  const item = scope.knowledge?.find(row => row.sourceId === reference.sourceId && row.root === reference.root && row.path === reference.path && row.scope === reference.scope && row.revision === reference.revision)
  if (!item) throw new Error('知识来源引用已撤权或失效，请重新搜索')
  return item.content
}
const normalize = (text: string): string => text.normalize('NFKC').toLowerCase().replace(/(?<![0-9,])[0-9]{1,3}(?:,[0-9]{3})+(?![0-9,])/g, value => value.replaceAll(',', ''))
function findQuery(text: string, query: string, before = text.length, after = 0): number {
  let start = text.indexOf(query, Math.max(0, after - query.length + 1))
  while (start >= 0 && start < before) {
    if (!/^[0-9]+$/.test(query) || (!/[0-9]/.test(text[start - 1] ?? '') && !/[0-9]/.test(text[start + query.length] ?? ''))) return start
    start = text.indexOf(query, start + 1)
  }
  return -1
}
function matchKind(text: string, query: string): 'exact' | 'normalized' | undefined {
  if (findQuery(text.toLowerCase(), query.toLowerCase()) >= 0) return 'exact'
  if (findQuery(normalize(text), normalize(query)) >= 0) return 'normalized'
}
function chunkReader(terms: readonly string[]) {
  const exact = terms.map(term => term.toLowerCase())
  const normalized = terms.map(normalize)
  const guard = Math.max(0, ...normalized.filter(term => /^\d+$/.test(term)).map(term => term.length + 1))
  const digit = (char: string) => /\d/.test(char.normalize('NFKC'))
  const half = MAX_CHUNK / 2
  return (text: string, start: number) => {
    const end = start + MAX_CHUNK
    if (end >= text.length || !terms.length) return text.slice(start, end)
    const window = text.slice(end - half, end + half)
    let cut = end
    const check = (queries: string[], transform: (s: string) => string) => {
      const full = transform(window)
      if (!queries.some(term => full.includes(term))) return
      const left = transform(window.slice(0, half)), right = transform(window.slice(half))
      for (const term of queries) {
        const index = findQuery(full, term, left.length, full.length - right.length)
        if (index < 0 || (findQuery(left, term) >= 0 && findQuery(right, term) >= 0)) continue
        cut = Math.min(cut, end - half + (left.length === half ? index : 0))
      }
    }
    check(exact, s => s.toLowerCase())
    if (/[^\p{ASCII}]|,/u.test(window) || normalized.some((term, i) => term !== exact[i])) check(normalized, normalize)
    if (guard && digit(text[cut]!)) {
      let first = cut
      while (first > start && cut - first < 2 * guard && digit(text[first - 1]!)) first--
      if (cut - first === 2 * guard) cut -= guard
      else if (first > start) cut = first
    }
    // 近义词、归一化和数字边界调整都不能截断原词。纯数字已按完整数字串处理。
    if (cut < end && !/^\d+$/.test(normalized[0]!)) {
      const original = text.slice(start, end)
      const match = matchKind(original, terms[0]!)
      if (match) {
        const left = match === 'exact' ? original.toLowerCase() : normalize(original)
        const query = match === 'exact' ? exact[0]! : normalized[0]!
        const index = findQuery(left, query, cut - start, cut - start)
        if (left.length !== MAX_CHUNK) cut = end
        else if (index >= 0) cut = start + index
      }
    }
    return text.slice(start, cut)
  }
}
function synonymTerms(scope: RetrievalScope, query: string): { terms: string[]; content?: string } {
  if (!scope.synonymsFile) return { terms: [] }
  if (scope.fileAllowed && !scope.fileAllowed(scope.synonymsFile)) throw new Error('受管近义资料未授权')
  resolveModuleReadPath(scope.dir, scope.synonymsFile, ['assets', 'data'])
  const content = readModuleFile(scope.dir, scope.synonymsFile).content
  if (Buffer.byteLength(content) > 65536) throw new Error('检索近义表超过64 KiB')
  let groups: unknown
  try { groups = JSON.parse(content) } catch { throw new Error('检索近义表必须为JSON词组数组') }
  if (!Array.isArray(groups) || groups.length > 128 || groups.some(group => !Array.isArray(group) || group.length < 2 || group.length > 16 || group.some(term => typeof term !== 'string' || !term.trim() || term.length > 128))) throw new Error('检索近义表词组无效或超限')
  const needle = normalize(query), terms = new Set<string>()
  for (const group of groups as string[][]) if (group.some(term => normalize(term) === needle)) for (const term of group) if (normalize(term) !== needle) terms.add(term)
  if (terms.size > 32) throw new Error('检索近义扩展超过32项')
  return { terms: [...terms], content }
}
function timeOf(value: unknown): number | undefined {
  const time = typeof value === 'number' ? value : typeof value === 'string' && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN
  return Number.isSafeInteger(time) && time >= 0 && time <= 8640000000000000 ? time : undefined
}

function fileContent(scope: RetrievalScope, path: string): string {
  if (scope.fileAllowed && !scope.fileAllowed(path)) throw new Error('受管知识资料未授权')
  if (!scope.paths.some(allowed => allowed === path || (allowed.endsWith('/') && path.startsWith(allowed))
    || (isProtectedDataPath(path) && declaredResourcePath(scope.dir, allowed) === path && (!scope.fileAllowed || scope.fileAllowed(allowed))))) throw new Error('检索来源未授权')
  if (declaredResourcePath(scope.dir, path) !== path) throw new Error('检索引用已失效，请重新搜索')
  resolveModuleReadPath(scope.dir, path, ['assets', 'data'], { allowRootMemory: true })
  return readModuleFile(scope.dir, path).content
}

function filePaths(scope: RetrievalScope): string[] {
  const paths = new Set<string>()
  const builtin = scope.paths.some(path => path === 'assets' || path.startsWith('assets/'))
    ? findModuleDir(packageModulesDir(), basename(scope.dir)) : undefined
  let total = 0
  const walk = (path: string): void => {
    const resolved = resolveModuleReadPath(scope.dir, path, ['assets', 'data'], { allowRootMemory: true })
    if (!modulePathExists(resolved)) return
    const stat = lstatSync(resolved)
    if (stat.isDirectory()) {
      const entries = new Set(readdirSync(resolved))
      if (builtin !== undefined && (path === 'assets' || path.startsWith('assets/'))) {
        const fallback = resolveModuleReadPath(builtin, path, ['assets'])
        if (modulePathExists(fallback) && lstatSync(fallback).isDirectory()) {
          for (const entry of readdirSync(fallback)) entries.add(entry)
        }
      }
      for (const entry of [...entries].sort()) walk(path + '/' + entry)
    } else {
      if (!stat.isFile()) throw new Error('检索来源不是普通文件')
      if (!paths.has(path)) total += stat.size
      paths.add(path)
      if (paths.size > MAX_ASSET_FILES || total > MAX_ASSET_BYTES) throw new Error('检索来源超过数量或总大小上限')
    }
  }
  for (const path of scope.paths) {
    if (isProtectedDataPath(path) && scope.fileAllowed && !scope.fileAllowed(path)) continue
    const selected = path.endsWith('/') ? path.slice(0, -1) : declaredResourcePath(scope.dir, path)
    const resolved = resolveModuleReadPath(scope.dir, selected, ['assets', 'data'], { allowRootMemory: true })
    if (!modulePathExists(resolved)) continue
    if (lstatSync(resolved).isDirectory() && !path.endsWith('/')) throw new Error('检索目录白名单必须以 / 结尾')
    walk(selected)
  }
  return [...paths].filter(path => !scope.fileAllowed || scope.fileAllowed(path))
}

export function createModuleRetrieval(scopeOf: () => RetrievalScope, loadSession?: LoadRetrievalSession, withEvidence: <T>(callback: (verify?: () => Promise<void>) => Promise<T>, signal?: AbortSignal, sessionIds?: readonly string[]) => Promise<T> = callback => callback()) {
  const projectors = new Map<string, { project: ReturnType<typeof createRetrievalEventProjection>; weight: number }>()
  let projectionCacheBytes = 0
  const project = (id: string, events: readonly RetrievalEvent[]) => {
    let entry = projectors.get(id)
    if (entry) projectors.delete(id)
    else entry = { project: createRetrievalEventProjection(true), weight: 0 }
    projectors.set(id, entry)
    const projection = entry.project(events)
    // shortcut: 缓存按内容估算权重；调整每事件开销前应测量实际堆占用。
    const weight = projection.contentBytes + events.length * 64
    projectionCacheBytes += weight - entry.weight
    entry.weight = weight
    while (projectionCacheBytes > MAX_RETRIEVAL_PROJECTION_CACHE_BYTES && projectors.size > 0) {
      const oldestId = projectors.keys().next().value!
      const oldest = projectors.get(oldestId)!
      projectors.delete(oldestId)
      projectionCacheBytes -= oldest.weight
    }
    return projection
  }
  return {
    search: (input: RetrievalQuery, signal?: AbortSignal) => withEvidence(verify => createRetrievalOperation(scopeOf, loadSession, verify, project, signal).search(input), signal),
    open: (reference: RetrievalReference, signal?: AbortSignal) => withEvidence(verify => createRetrievalOperation(scopeOf, loadSession, verify, project, signal).open(reference), signal,
      reference?.kind === 'session' || reference?.kind === 'ledger' ? [reference.sessionId] : []),
    refresh: (signal?: AbortSignal) => withEvidence(verify => createRetrievalOperation(scopeOf, loadSession, verify, project, signal).refresh(), signal, []),
  }
}
function selectHits(hits: RetrievalHit[], offset = 0, limit = hits.length) {
  const selected: RetrievalHit[] = []
  let bytes = 0
  for (let index = offset; index < hits.length && index < offset + limit; index++) {
    const hit = hits[index]!
    bytes += Buffer.byteLength(JSON.stringify(hit))
    if (bytes > 65536) break
    selected.push(hit)
  }
  return selected
}

function createRetrievalOperation(scopeOf: () => RetrievalScope, loadSession: LoadRetrievalSession | undefined, verifyEvidence: (() => Promise<void>) | undefined,
  project: (id: string, events: readonly RetrievalEvent[]) => ReturnType<ReturnType<typeof createRetrievalEventProjection>>, signal?: AbortSignal) {
  const projections = new Map<string, ReturnType<typeof project>>()
  const referenceOf = (scope: RetrievalScope, id: string, event: RetrievalEvent, content: string, start: number, end: number): SessionReference => ({
    kind: 'session', moduleId: scope.moduleId, sessionId: id, seqs: [event.seq], start, end,
    revision: 'public1:' + digest(JSON.stringify([retrievalEventRevision(event), content])),
  })
  const assertSessionAuthorized = (scope: RetrievalScope, id: string): void => {
    const current = scopeOf()
    if (current.moduleId !== scope.moduleId || current.dir !== scope.dir || (current.session?.id !== id && !current.sessions?.includes(id))) throw new Error('检索会话未授权')
  }
  async function authorizedSession(scope: RetrievalScope, id: string): Promise<RetrievalSession> {
    signal?.throwIfAborted()
    assertSessionAuthorized(scope, id)
    if (scope.session?.id === id) return scope.session
    if (!scope.sessions?.includes(id)) throw new Error('检索会话未授权')
    let session: RetrievalSession | undefined
    try { session = await loadSession?.(id, signal) } catch {
      signal?.throwIfAborted()
      throw new Error('授权会话不可读取')
    }
    signal?.throwIfAborted()
    assertSessionAuthorized(scope, id)
    if (!session || session.id !== id) throw new Error('授权会话不可读取')
    return session
  }
  async function indexSession(scope: RetrievalScope, id: string) {
    const session = await authorizedSession(scope, id), rawEvents = session.snapshotEvents(), projection = project(id, rawEvents)
    const events = rawEvents.filter(event => !scope.eventAllowed || scope.eventAllowed(id, event))
    assertSessionAuthorized(scope, id)
    const rows = []
    for (const event of events) {
      if (!Number.isSafeInteger(event.seq) || event.seq < 0) throw new Error('授权会话事件身份无效')
      const content = projection.contents.get(event.seq)
      if (content) rows.push({ seq: event.seq, content })
    }
    if (new Set(rows.map(row => row.seq)).size !== rows.length) throw new Error('授权会话事件身份重复')
    if (rows.reduce((bytes, row) => bytes + Buffer.byteLength(row.content), 0) > MAX_ASSET_BYTES) throw new Error('授权会话检索超过64 MiB上限')
    projections.set(id, projection)
    return { events, rows, session }
  }
  const sessionIds = (scope: RetrievalScope) => new Set([...(scope.session ? [scope.session.id] : []), ...(scope.sessions ?? [])])
  const verifyHits = async (scope: RetrievalScope, hits: RetrievalHit[]) => {
    await verifyEvidence?.()
    const current = scopeOf()
    if (current.moduleId !== scope.moduleId || current.dir !== scope.dir) throw new Error('检索模块未授权')
    for (const { reference } of hits) {
      if (reference.kind === 'session') {
        assertSessionAuthorized(current, reference.sessionId)
        if (current.eventAllowed) {
          const projection = projections.get(reference.sessionId)
          const event = projection?.bySeq.get(reference.seqs[0]!), content = projection?.contents.get(reference.seqs[0]!)
          if (!event || !current.eventAllowed(reference.sessionId, event) || !content
            || referenceOf(current, reference.sessionId, event, content, reference.start, reference.end).revision !== reference.revision) throw new Error('历史来源已撤权或失效')
        }
      }
      else if (reference.kind === 'knowledge') knowledgeContent(current, reference)
      else if (digest(fileContent(current, reference.path)) !== reference.revision) throw new Error('检索引用已失效，请重新搜索')
    }
  }
  const resultOf = async (scope: RetrievalScope, hits: RetrievalHit[]) => {
    await verifyHits(scope, hits)
    return { hits: selectHits(hits) }
  }
  const timeline = async (input: RetrievalQuery, limit: number) => {
    const scope = scopeOf(), hits: RetrievalHit[] = [], versions: unknown[] = [], revalidate: Array<() => void> = []
    const chunk = chunkReader(input.query === undefined ? [] : [input.query])
    const since = input.since === undefined ? undefined : timeOf(input.since), until = input.until === undefined ? undefined : timeOf(input.until)
    if ((input.since !== undefined && since === undefined) || (input.until !== undefined && until === undefined) || (since !== undefined && until !== undefined && since > until)) throw new Error('时间线需要明确有效的since/until时间')
    let bytes = 0
    const add = (reference: SearchReference, content: string, value: unknown): void => {
      bytes += Buffer.byteLength(content)
      if (bytes > MAX_ASSET_BYTES) throw new Error('时间线来源超过64 MiB')
      const time = timeOf(value)
      if ((since !== undefined || until !== undefined) && (time === undefined || (since !== undefined && time < since) || (until !== undefined && time > until))) return
      if (input.query !== undefined && !matchKind(content, input.query)) return
      hits.push({ reference, content, time: time === undefined ? null : new Date(time).toISOString(), timeState: time === undefined ? 'unknown' : 'known' })
    }
    for (const path of filePaths(scope)) {
      if (!isTimelineSource(path)) continue
      const content = fileContent(scope, path), revision = digest(content)
      versions.push(['file', path, revision])
      revalidate.push(() => { if (digest(fileContent(scopeOf(), path)) !== revision) throw new Error('时间线来源已变化，请重新查询') })
      let offset = 0
      for (const line of content.split('\n')) {
        if (line.trim()) {
          let row: { t?: unknown }
          try { row = JSON.parse(line) } catch { throw new Error('时间线账本含无效记录') }
          if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('时间线账本含无效记录')
          for (let part = 0; part < line.length;) {
            const piece = chunk(line, part)
            add({ kind: 'file', moduleId: scope.moduleId, path, revision, start: offset + part, end: offset + part + piece.length }, piece, row.t)
            part += piece.length
          }
        }
        offset += line.length + 1
      }
    }
    for (const id of sessionIds(scope)) {
      const { events, rows, session } = await indexSession(scope, id)
      const bySeq = new Map(events.map(event => [event.seq, event]))
      const revision = digest(JSON.stringify(events))
      versions.push(['session', id, revision])
      revalidate.push(() => {
        assertSessionAuthorized(scope, id)
        const latestScope = scopeOf(), latest = session.snapshotEvents().filter(event => !latestScope.eventAllowed || latestScope.eventAllowed(id, event))
        if (digest(JSON.stringify(latest)) !== revision) throw new Error('时间线来源已变化，请重新查询')
      })
      const times = new Map(events.map(event => [event.seq, event.time]))
      for (const row of rows) {
        for (let start = 0; start < row.content.length;) {
          const piece = chunk(row.content, start)
          add(referenceOf(scope, id, bySeq.get(row.seq)!, row.content, start, start + piece.length), piece, times.get(row.seq))
          start += piece.length
        }
      }
    }
    await verifyHits(scope, hits)
    const current = scopeOf()
    if (JSON.stringify([current.moduleId, current.dir, current.paths, [...sessionIds(current)]]) !== JSON.stringify([scope.moduleId, scope.dir, scope.paths, [...sessionIds(scope)]])) throw new Error('时间线来源声明已变化')
    for (const check of revalidate) check()
    const sourceKey = (hit: RetrievalHit): string => hit.reference.kind !== 'session' ? '0:' + hit.reference.path + ':' + String(hit.reference.start).padStart(12, '0') : '1:' + hit.reference.sessionId + ':' + String(hit.reference.seqs[0]).padStart(16, '0') + ':' + hit.reference.start
    hits.sort((a, b) => (a.time === b.time ? 0 : a.time === null ? 1 : b.time === null ? -1 : a.time!.localeCompare(b.time!)) || sourceKey(a).localeCompare(sourceKey(b)))
    const version = digest(JSON.stringify([scope.moduleId, scope.dir, scope.paths, [...sessionIds(scope)], versions, input.query ?? null, since ?? null, until ?? null, limit]))
    let offset = 0
    if (input.cursor !== undefined) {
      let cursor: { version: string; offset: number }
      try { cursor = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')) } catch { throw new Error('时间线游标无效') }
      if (!cursor || Object.keys(cursor).sort().join(',') !== 'offset,version' || cursor.version !== version || !Number.isSafeInteger(cursor.offset) || cursor.offset < 0 || cursor.offset >= hits.length) throw new Error('时间线游标已失效，请重新查询')
      offset = cursor.offset
    }
    const selected = selectHits(hits, offset, limit)
    const next = offset + selected.length
    return { hits: selected, ...(next < hits.length ? { nextCursor: Buffer.from(JSON.stringify({ version, offset: next })).toString('base64url') } : {}) }
  }
  return {
    async search(input: RetrievalQuery) {
      if (input.mode !== undefined && input.mode !== 'search' && input.mode !== 'timeline') throw new Error('检索模式无效')
      if ((input.query !== undefined || input.mode !== 'timeline') && (typeof input.query !== 'string' || input.query.trim().length === 0 || input.query.length > 1024)) throw new Error('检索 query 必须为1–1024字符')
      const limit = input.limit ?? 20
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error('检索 limit 必须为1–50')
      if (input.cursor !== undefined && (typeof input.cursor !== 'string' || input.cursor.length > 2048)) throw new Error('时间线游标无效')
      if (input.mode === 'timeline') return timeline(input, limit)
      if (input.since !== undefined || input.until !== undefined || input.cursor !== undefined) throw new Error('时间过滤和游标只用于时间线')
      const scope = scopeOf(), query = input.query!, candidates: RetrievalHit[] = []
      const synonyms = synonymTerms(scope, query)
      const chunk = chunkReader([query, ...synonyms.terms])
      let candidateBytes = 0
      const candidateFor = (content: string) => {
        const match = matchKind(content, query)
        if (!match && !scope.synonymsFile) return
        candidateBytes += Buffer.byteLength(content)
        if (candidateBytes > MAX_ASSET_BYTES) throw new Error('检索候选超过64 MiB')
        return { content, match }
      }
      for (const document of scope.knowledge ?? []) {
        const { content, ...reference } = document
        for (let start = 0; start < content.length;) {
          const piece = chunk(content, start), end = start + piece.length
          const candidate = candidateFor(piece)
          if (candidate) candidates.push({ reference: { ...reference, start, end }, ...candidate })
          start = end
        }
      }
      for (const path of filePaths(scope)) {
        const content = fileContent(scope, path), revision = digest(content)
        let offset = 0
        for (const line of content.split('\n')) {
          for (let part = 0; part < line.length;) {
            const piece = chunk(line, part)
            const candidate = candidateFor(piece)
            if (candidate) candidates.push({ reference: { kind: 'file', moduleId: scope.moduleId, path, revision, start: offset + part, end: offset + part + candidate.content.length }, ...candidate })
            part += piece.length
            if (!scope.synonymsFile && candidates.length === limit) return resultOf(scope, candidates)
          }
          offset += line.length + 1
        }
      }
      for (const id of sessionIds(scope)) {
        const { events, rows } = await indexSession(scope, id)
        const bySeq = new Map(events.map(event => [event.seq, event]))
        for (const row of rows) {
          for (let start = 0; start < row.content.length;) {
            const piece = chunk(row.content, start), end = start + piece.length
            const candidate = candidateFor(piece)
            if (candidate) {
              const reference = referenceOf(scope, id, bySeq.get(row.seq)!, row.content, start, end)
              candidates.push({ reference, ...candidate })
            }
            start = end
            if (!scope.synonymsFile && candidates.length === limit) return resultOf(scope, candidates)
          }
        }
      }
      const hits = candidates.filter(candidate => candidate.match)
      hits.sort((a, b) => Number(a.match === 'normalized') - Number(b.match === 'normalized'))
      if (hits.length < 3 && synonyms.terms.length) for (const candidate of candidates) {
        if (!candidate.match && synonyms.terms.some(term => matchKind(candidate.content, term))) hits.push({ ...candidate, match: 'synonym' })
      }
      const current = scopeOf()
      if (current.synonymsFile !== scope.synonymsFile || (scope.synonymsFile && readModuleFile(current.dir, scope.synonymsFile).content !== synonyms.content)) throw new Error('检索近义表已变化，请重新搜索')
      const selected = selectHits(hits, 0, limit)
      await verifyHits(scope, selected)
      return { hits: selected }
    },
    async open(reference: RetrievalReference) {
      const scope = scopeOf()
      if (!reference || reference.moduleId !== scope.moduleId) throw new Error('检索引用未授权或无效')
      if (reference.kind === 'ledger') {
        if (Object.keys(reference).some(key => !['kind', 'moduleId', 'targetId', 'sessionId'].includes(key))) throw new Error('账本引用含未知字段')
        const record = scope.record?.(reference.targetId)
        if (!record || record.sessionId !== reference.sessionId) throw new Error('账本来源已撤权或失效')
        const session = await authorizedSession(scope, record.sessionId)
        const projection = project(record.sessionId, session.snapshotEvents())
        const event = projection.bySeq.get(record.seq), content = projection.contents.get(record.seq)
        await verifyEvidence?.()
        const current = scopeOf(), latest = current.record?.(reference.targetId)
        if (!event || !content || latest?.sessionId !== record.sessionId || latest.seq !== record.seq || latest.version !== record.version
          || retrievalEventRevision(event) !== record.version || !current.eventAllowed?.(record.sessionId, event)) throw new Error('账本来源已撤权或失效')
        const end = Math.min(content.length, MAX_CHUNK)
        const nextReference = end < content.length ? referenceOf(scope, session.id, event, content, end, Math.min(content.length, end + MAX_CHUNK)) : undefined
        return { reference, content: content.slice(0, end), totalChars: content.length, ...(nextReference ? { nextReference } : {}) }
      }
      if (Object.keys(reference).some(key => !['kind', 'moduleId', 'path', 'revision', 'start', 'end', 'sessionId', 'seqs', 'root', 'scope', 'sourceId'].includes(key))) throw new Error('检索引用含未知字段')
      if (reference.kind === 'knowledge') {
        const content = knowledgeContent(scope, reference)
        if (!Number.isSafeInteger(reference.start) || !Number.isSafeInteger(reference.end) || reference.start < 0 || reference.end <= reference.start || reference.end > content.length || reference.end - reference.start > MAX_CHUNK) throw new Error('检索引用范围无效')
        return { reference, content: content.slice(reference.start, reference.end) }
      }
      if (reference.kind === 'session') {
        const session = await authorizedSession(scope, reference.sessionId), rawEvents = session.snapshotEvents()
        const projection = project(reference.sessionId, rawEvents), events = rawEvents.filter(event => !scope.eventAllowed || scope.eventAllowed(reference.sessionId, event))
        assertSessionAuthorized(scope, reference.sessionId)
        if (reference.revision.startsWith('public1:')) {
          if (reference.seqs.length !== 1) throw new Error('检索引用事件身份无效')
          const event = events.find(event => event.seq === reference.seqs[0]), content = event && projection.contents.get(event.seq)
          if (!event || !content || referenceOf(scope, session.id, event, content, reference.start, reference.end).revision !== reference.revision) throw new Error('检索引用已失效，请重新搜索')
          if (!Number.isSafeInteger(reference.start) || !Number.isSafeInteger(reference.end) || reference.start < 0 || reference.end <= reference.start || reference.end > content.length || reference.end - reference.start > MAX_CHUNK) throw new Error('检索引用范围无效')
          const nextReference = reference.end < content.length ? referenceOf(scope, session.id, event, content, reference.end, Math.min(content.length, reference.end + MAX_CHUNK)) : undefined
          return { reference, content: content.slice(reference.start, reference.end), totalChars: content.length, ...(nextReference ? { nextReference } : {}) }
        }
        const content = sessionReferenceText(events, reference.seqs)
        if (digest(content) !== reference.revision) throw new Error('检索引用已失效，请重新搜索')
        const expected = makeSessionReference(scope.moduleId, session.id, events, reference.seqs, reference)
        if (expected.revision !== reference.revision) throw new Error('检索引用已失效，请重新搜索')
        const nextReference = reference.end < content.length ? makeSessionReference(scope.moduleId, session.id, events, reference.seqs, { start: reference.end }) : undefined
        return { reference, content: content.slice(reference.start, reference.end), totalChars: content.length, ...(nextReference ? { nextReference } : {}) }
      }
      if (reference.kind !== 'file') throw new Error('检索引用无效')
      const content = fileContent(scope, reference.path)
      if (digest(content) !== reference.revision) throw new Error('检索引用已失效，请重新搜索')
      if (!Number.isSafeInteger(reference.start) || !Number.isSafeInteger(reference.end) || reference.start < 0 || reference.end <= reference.start || reference.end > content.length || reference.end - reference.start > MAX_CHUNK) throw new Error('检索引用范围无效')
      return { reference, content: content.slice(reference.start, reference.end) }
    },
    async refresh() {
      signal?.throwIfAborted()
      const scope = scopeOf(), files = filePaths(scope)
      for (const path of files) fileContent(scope, path)
      let events = 0
      const ids = sessionIds(scope)
      for (const id of ids) events += (await indexSession(scope, id)).rows.length
      await verifyEvidence?.()
      signal?.throwIfAborted()
      return { state: 'ready' as const, files: files.length, sessions: ids.size, events }
    },
  }
}
