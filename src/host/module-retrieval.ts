import { revisionOf as digest } from './module-write.ts'
import { lstatSync, readdirSync } from 'node:fs'
import { basename } from 'node:path'
import { readModuleFile } from './module-files.ts'
import { resolveModuleReadPath } from './module-file-path.ts'
import { modulePathExists } from './module-install.ts'
import { isPrivateModulePath } from './capability-resources.ts'
import { findModuleDir, packageModulesDir } from './module-dirs.ts'
import { MAX_ASSET_BYTES, MAX_ASSET_FILES } from '../shared/asset-transfer.ts'
import { sessionReferenceText, MAX_REFERENCE_CHARS } from '../engine/retrieval-reference.ts'
import type { RetrievalEvent, SessionReference } from '../engine/retrieval-reference.ts'
import { createRetrievalEventProjection, isRetrievalUserEvent, retrievalEventRevision } from './retrieval-events.ts'
import type { ProjectedEvent } from './retrieval-events.ts'

export interface KnowledgeDocument { kind: 'knowledge'; moduleId: string; root: string; sourceId: string; revision: string; content: string }
export interface RetrievalSession { readonly id: string; snapshotEvents: () => readonly RetrievalEvent[] }
export type ReadEvidence = (id: string, seq: number, signal?: AbortSignal) => Promise<RetrievalEvent | undefined>
interface RetrievalScope {
  moduleId: string
  dir: string
  paths: readonly string[]
  session: RetrievalSession
  latestUserSeq?: number
  synonymsFile?: string
  knowledge?: readonly KnowledgeDocument[]
  readEvidence: ReadEvidence
  record?: (id: string) => { sessionId: string; seq: number; version: string } | undefined
}
type FileReference = { kind: 'file'; moduleId: string; path: string; revision: string; start: number; end: number }
type KnowledgeReference = Omit<KnowledgeDocument, 'content'> & { start: number; end: number }
type SearchReference = FileReference | SessionReference | KnowledgeReference
export type RetrievalReference = SearchReference | { kind: 'ledger'; moduleId: string; sessionId: string; targetId: string; start?: number; revision?: string }
type RetrievalHit = { reference: SearchReference; content: string; match?: 'exact' | 'normalized' | 'synonym'; time?: string | null; timeState?: 'known' | 'unknown' }
interface RetrievalQuery { query?: string; mode?: 'search' | 'timeline'; since?: string; until?: string; limit?: number; cursor?: string }
const MAX_CHUNK = MAX_REFERENCE_CHARS
const MAX_RETRIEVAL_PROJECTION_CACHE_BYTES = 24 * 1024 * 1024
function knowledgeContent(scope: RetrievalScope, reference: KnowledgeReference): string {
  const item = scope.knowledge?.find(row => row.sourceId === reference.sourceId && row.root === reference.root && row.revision === reference.revision)
  if (!item) throw new Error('摘要引用已失效，请重新搜索')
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
  if (isPrivateModulePath(scope.synonymsFile)) throw new Error('近义表不能使用内部数据文件')
  const file = resolveModuleReadPath(scope.dir, scope.synonymsFile, ['assets', 'data'])
  const content = readModuleFile(scope.dir, scope.synonymsFile).content
  if (!content && !modulePathExists(file)) throw new Error('检索近义表文件不存在：' + scope.synonymsFile)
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
  if (isPrivateModulePath(path)) throw new Error('内部数据文件不参与普通检索')
  if (!scope.paths.some(allowed => allowed === path || (allowed.endsWith('/') && path.startsWith(allowed)))) throw new Error('资料超出检索范围')
  resolveModuleReadPath(scope.dir, path, ['assets', 'data'], { allowRootMemory: true })
  return readModuleFile(scope.dir, path).content
}

function filePaths(scope: RetrievalScope): string[] {
  const paths = new Set<string>()
  const builtin = scope.paths.some(path => path === 'assets' || path.startsWith('assets/'))
    ? findModuleDir(packageModulesDir(), basename(scope.dir)) : undefined
  let total = 0
  const walk = (path: string): void => {
    if (isPrivateModulePath(path)) return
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
    if (isPrivateModulePath(path)) continue
    const selected = path.endsWith('/') ? path.slice(0, -1) : path
    const resolved = resolveModuleReadPath(scope.dir, selected, ['assets', 'data'], { allowRootMemory: true })
    if (!modulePathExists(resolved)) continue
    if (lstatSync(resolved).isDirectory() && !path.endsWith('/')) throw new Error('检索目录白名单必须以 / 结尾')
    walk(selected)
  }
  return [...paths]
}

function selectHits(hits: RetrievalHit[], offset: number, limit: number) {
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

export function createModuleRetrieval(scopeOf: () => RetrievalScope) {
  let project = createRetrievalEventProjection(true)
  const sessionView = (scope: RetrievalScope) => {
    const events = scope.session.snapshotEvents()
    const { bySeq, contentBytes } = project(events)
    if (contentBytes + events.length * 64 > MAX_RETRIEVAL_PROJECTION_CACHE_BYTES) project = createRetrievalEventProjection(true)
    const turn = scope.latestUserSeq ?? events.findLast(isRetrievalUserEvent)?.seq ?? -1
    return { events, bySeq, turn }
  }
  const visible = (event: RetrievalEvent, turn: number) => event.seq <= turn || (event.type !== 'assistant/message' && event.type !== 'tool/result')
  const publicRevision = (row: ProjectedEvent) => row.revision ??= 'public1:' + digest(JSON.stringify([retrievalEventRevision(row.event), row.content]))
  const referenceOf = (scope: RetrievalScope, row: ProjectedEvent, start: number, end: number): SessionReference => ({
    kind: 'session', moduleId: scope.moduleId, sessionId: scope.session.id, seqs: [row.event.seq], start, end, revision: publicRevision(row),
  })
  function sessionRows(scope: RetrievalScope) {
    const { bySeq, turn } = sessionView(scope)
    const rows: ProjectedEvent[] = []
    let bytes = 0
    for (const row of bySeq.values()) {
      if (!visible(row.event, turn)) continue
      bytes += Buffer.byteLength(row.content)
      if (bytes > MAX_ASSET_BYTES) throw new Error('会话检索超过64 MiB上限')
      rows.push(row)
    }
    return rows
  }
  const verifyHits = (scope: RetrievalScope, hits: RetrievalHit[]) => {
    const current = scopeOf()
    if (current.moduleId !== scope.moduleId || current.dir !== scope.dir) throw new Error('模块未挂载检索能力')
    if (current.session.id !== scope.session.id) throw new Error('会话超出检索范围')
    const files = new Map<string, string>()
    const verifyFile = (path: string, revision: string) => {
      let actual = files.get(path)
      if (actual === undefined) {
        actual = digest(fileContent(current, path))
        files.set(path, actual)
      }
      if (actual !== revision) throw new Error('检索引用已失效，请重新搜索')
    }
    for (const { reference } of hits) {
      if (reference.kind === 'file') verifyFile(reference.path, reference.revision)
      else if (reference.kind === 'knowledge') knowledgeContent(current, reference)
    }
    return { current, verifyFile }
  }
  const timeline = (input: RetrievalQuery, limit: number) => {
    const scope = scopeOf(), hits: RetrievalHit[] = [], versions: unknown[] = []
    const files = new Map<string, string>()
    const chunk = chunkReader(input.query === undefined ? [] : [input.query])
    const since = input.since === undefined ? undefined : timeOf(input.since), until = input.until === undefined ? undefined : timeOf(input.until)
    if ((input.since !== undefined && since === undefined) || (input.until !== undefined && until === undefined) || (since !== undefined && until !== undefined && since > until)) throw new Error('时间线需要明确有效的since/until时间')
    let bytes = 0
    const add = (reference: () => SearchReference, content: string, value: unknown): void => {
      bytes += Buffer.byteLength(content)
      if (bytes > MAX_ASSET_BYTES) throw new Error('时间线来源超过64 MiB')
      const time = timeOf(value)
      if ((since !== undefined || until !== undefined) && (time === undefined || (since !== undefined && time < since) || (until !== undefined && time > until))) return
      if (input.query !== undefined && !matchKind(content, input.query)) return
      hits.push({ reference: reference(), content, time: time === undefined ? null : new Date(time).toISOString(), timeState: time === undefined ? 'unknown' : 'known' })
    }
    for (const path of filePaths(scope)) {
      if (!/\.jsonl$/i.test(path)) continue
      const content = fileContent(scope, path), revision = digest(content)
      versions.push(['file', path, revision])
      files.set(path, revision)
      let offset = 0
      for (const line of content.split('\n')) {
        const start = offset
        offset += line.length + 1
        if (!line.trim()) continue
        let row: { t?: unknown }
        try { row = JSON.parse(line) } catch { continue }
        const time = timeOf(row?.t)
        if (time === undefined) continue
        for (let part = 0; part < line.length;) {
          const piece = chunk(line, part)
          add(() => ({ kind: 'file', moduleId: scope.moduleId, path, revision, start: start + part, end: start + part + piece.length }), piece, time)
          part += piece.length
        }
      }
    }
    for (const row of sessionRows(scope)) {
      const before = hits.length
      for (let start = 0; start < row.content.length;) {
        const piece = chunk(row.content, start)
        add(() => referenceOf(scope, row, start, start + piece.length), piece, row.event.time)
        start += piece.length
      }
      if (hits.length > before) versions.push(['session', scope.session.id, publicRevision(row)])
    }
    const { current, verifyFile } = verifyHits(scope, hits)
    if (JSON.stringify(current.paths) !== JSON.stringify(scope.paths)) throw new Error('时间线来源声明已变化')
    for (const [path, revision] of files) verifyFile(path, revision)
    const sourceKey = ({ reference }: RetrievalHit) => reference.kind === 'session'
      ? '1:' + reference.sessionId + ':' + String(reference.seqs[0]).padStart(16, '0') : '0:' + (reference.kind === 'file' ? reference.path : reference.sourceId)
    hits.sort((a, b) => (a.time === b.time ? 0 : a.time === null ? 1 : b.time === null ? -1 : a.time!.localeCompare(b.time!))
      || sourceKey(a).localeCompare(sourceKey(b)) || a.reference.start - b.reference.start)
    const version = digest(JSON.stringify([scope.moduleId, scope.dir, scope.paths, [scope.session.id], versions, input.query ?? null, since ?? null, until ?? null, limit]))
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
    async search(input: RetrievalQuery, signal?: AbortSignal) {
      signal?.throwIfAborted()
      if (input.mode !== undefined && input.mode !== 'search' && input.mode !== 'timeline') throw new Error('检索模式无效')
      if ((input.query !== undefined || input.mode !== 'timeline') && (typeof input.query !== 'string' || input.query.trim().length === 0 || input.query.length > 1024)) throw new Error('检索 query 必须为1–1024字符')
      const limit = input.limit ?? 20
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error('检索 limit 必须为1–50')
      if (input.cursor !== undefined && (typeof input.cursor !== 'string' || input.cursor.length > 2048)) throw new Error('时间线游标无效')
      if (input.mode === 'timeline') return timeline(input, limit)
      if (input.since !== undefined || input.until !== undefined || input.cursor !== undefined) throw new Error('时间过滤和游标只用于时间线')
      const scope = scopeOf(), query = input.query!
      const synonyms = synonymTerms(scope, query)
      const chunk = chunkReader([query, ...synonyms.terms])
      const exact: RetrievalHit[] = [], normalized: RetrievalHit[] = [], candidates: RetrievalHit[] = []
      let candidateBytes = 0
      const scan = (text: string, reference: (start: number, end: number) => SearchReference) => {
        for (let start = 0; start < text.length;) {
          const content = chunk(text, start), end = start + content.length
          const match = matchKind(content, query)
          if (match || synonyms.terms.length) {
            candidateBytes += Buffer.byteLength(content)
            if (candidateBytes > MAX_ASSET_BYTES) throw new Error('检索候选超过64 MiB')
            if (match === 'exact' || exact.length + normalized.length < limit) {
              const hits = match === 'exact' ? exact : match === 'normalized' ? normalized : candidates
              hits.push({ reference: reference(start, end), content, match })
              if (exact.length === limit) return true
            }
          }
          start = end
        }
        return false
      }
      const result = () => {
        const hits = exact.concat(normalized)
        if (hits.length < 3) for (const candidate of candidates) {
          if (hits.length >= limit) break
          if (synonyms.terms.some(term => matchKind(candidate.content, term))) hits.push({ ...candidate, match: 'synonym' })
        }
        const selected = selectHits(hits, 0, limit)
        const { current } = verifyHits(scope, selected)
        if (current.synonymsFile !== scope.synonymsFile || (scope.synonymsFile && readModuleFile(current.dir, scope.synonymsFile).content !== synonyms.content)) throw new Error('检索近义表已变化，请重新搜索')
        return { hits: selected }
      }
      for (const { content, ...reference } of scope.knowledge ?? []) {
        if (scan(content, (start, end) => ({ ...reference, start, end }))) return result()
      }
      for (const path of filePaths(scope)) {
        const content = fileContent(scope, path), revision = digest(content)
        let offset = 0
        for (const line of content.split('\n')) {
          if (scan(line, (start, end) => ({ kind: 'file', moduleId: scope.moduleId, path, revision, start: offset + start, end: offset + end }))) return result()
          offset += line.length + 1
        }
      }
      for (const row of sessionRows(scope)) {
        if (scan(row.content, (start, end) => referenceOf(scope, row, start, end))) return result()
      }
      return result()
    },
    async open(reference: RetrievalReference, signal?: AbortSignal) {
      signal?.throwIfAborted()
      const scope = scopeOf()
      if (!reference || reference.moduleId !== scope.moduleId) throw new Error('检索引用无效')
      if (reference.kind === 'ledger') {
        if (Object.keys(reference).some(key => !['kind', 'moduleId', 'targetId', 'sessionId', 'start', 'revision'].includes(key))) throw new Error('账本引用含未知字段')
        const record = scope.record?.(reference.targetId)
        if (!record || !Number.isSafeInteger(record.seq) || record.seq < 0 || record.sessionId !== reference.sessionId) throw new Error('账本出处缺失或已变化')
        const start = reference.start ?? 0
        if (!Number.isSafeInteger(start) || start < 0 || ((start !== 0 || reference.revision !== undefined) && reference.revision !== record.version)) throw new Error('账本引用范围或版本无效')
        const event = await scope.readEvidence(record.sessionId, record.seq, signal)
        signal?.throwIfAborted()
        const current = scopeOf(), latest = current.record?.(reference.targetId)
        if (current.moduleId !== scope.moduleId || current.dir !== scope.dir || latest?.sessionId !== record.sessionId
          || latest.seq !== record.seq || latest.version !== record.version) throw new Error('账本出处缺失或已变化')
        if (event?.seq !== record.seq || event.type !== 'user/message' || retrievalEventRevision(event) !== record.version) throw new Error('账本原文已失效')
        const row = createRetrievalEventProjection()([event]).bySeq.get(record.seq)
        if (!row) throw new Error('账本原文不可见')
        const { content } = row
        if (start >= content.length) throw new Error('账本引用范围或版本无效')
        const end = Math.min(content.length, start + MAX_CHUNK)
        const nextReference = end < content.length ? { ...reference, start: end, revision: record.version } : undefined
        return { reference, content: content.slice(start, end), totalChars: content.length, ...(nextReference ? { nextReference } : {}) }
      }
      // 已投递的摘要引用还包含固定范围和由来源 ID 派生的文件名。
      if (reference.kind === 'knowledge' && 'scope' in reference && 'path' in reference) {
        const { scope: legacyScope, path, ...current } = reference
        if (legacyScope !== 'general' || path !== `publication-${current.sourceId}.md`) throw new Error('摘要引用已失效，请重新搜索')
        reference = current
      }
      if (Object.keys(reference).some(key => !['kind', 'moduleId', 'path', 'revision', 'start', 'end', 'sessionId', 'seqs', 'root', 'sourceId'].includes(key))) throw new Error('检索引用含未知字段')
      if (reference.kind === 'knowledge') {
        const content = knowledgeContent(scope, reference)
        if (!Number.isSafeInteger(reference.start) || !Number.isSafeInteger(reference.end) || reference.start < 0 || reference.end <= reference.start || reference.end > content.length || reference.end - reference.start > MAX_CHUNK) throw new Error('检索引用范围无效')
        return { reference, content: content.slice(reference.start, reference.end) }
      }
      if (reference.kind === 'session') {
        if (reference.sessionId !== scope.session.id) throw new Error('会话超出检索范围')
        const { events: rawEvents, bySeq: projected, turn } = sessionView(scope)
        let content: string
        const publicText = reference.revision.startsWith('public1:')
        if (publicText) {
          if (reference.seqs.length !== 1) throw new Error('检索引用事件身份无效')
          const row = projected.get(reference.seqs[0]!)
          if (!row || !visible(row.event, turn) || publicRevision(row) !== reference.revision) throw new Error('检索引用已失效，请重新搜索')
          content = row.content
        } else {
          const events = rawEvents.filter(event => projected.has(event.seq) && visible(event, turn))
          content = sessionReferenceText(events, reference.seqs)
          if (digest(content) !== reference.revision) throw new Error('检索引用已失效，请重新搜索')
        }
        const start = publicText ? reference.start : reference.start ?? 0
        const end = publicText ? reference.end : reference.end ?? Math.min(content.length, start + MAX_CHUNK)
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > content.length || end - start > MAX_CHUNK) throw new Error('检索引用范围无效')
        const nextReference = end < content.length ? { ...reference, start: end, end: Math.min(content.length, end + MAX_CHUNK) } : undefined
        return { reference: { ...reference, start, end }, content: content.slice(start, end), totalChars: content.length, ...(nextReference ? { nextReference } : {}) }
      }
      if (reference.kind !== 'file') throw new Error('检索引用无效')
      const content = fileContent(scope, reference.path)
      if (digest(content) !== reference.revision) throw new Error('检索引用已失效，请重新搜索')
      if (!Number.isSafeInteger(reference.start) || !Number.isSafeInteger(reference.end) || reference.start < 0 || reference.end <= reference.start || reference.end > content.length || reference.end - reference.start > MAX_CHUNK) throw new Error('检索引用范围无效')
      return { reference, content: content.slice(reference.start, reference.end) }
    },
    async refresh(signal?: AbortSignal) {
      signal?.throwIfAborted()
      const scope = scopeOf(), files = filePaths(scope)
      for (const path of files) fileContent(scope, path)
      return { state: 'ready' as const, files: files.length, events: sessionRows(scope).length }
    },
  }
}
