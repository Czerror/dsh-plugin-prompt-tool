import type { MemoryView } from './memory-view.ts'
import type { ToolExecutionSuccess } from '@deepseek-ai/dsh-tools'
import { revisionOf } from './module-write.ts'
import { MAX_REFERENCE_CHARS } from '../engine/retrieval-reference.ts'
import type { RetrievalReference } from './module-retrieval.ts'

export type RecallRequest = { action: 'recall'; query: string } | { action: 'resume' } | { action: 'detail'; targetId: string }
type RecordSource = ReturnType<MemoryView['visible']>[number]
type Entry = { id: string; type: string; '概要': string; [field: string]: unknown }

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

function excerpt(text: string, bytes: number) {
  let result = ''
  for (const point of text) {
    bytes -= size(point) - 2
    if (bytes < 0) return result + '…'
    result += point
  }
  return result
}

function compact(row: Entry, bytes: number, detail: boolean) {
  const entry: Record<string, ToolExecutionSuccess['value']> = { id: row.id, type: excerpt(row.type, Math.floor(bytes / 4)), '概要': '' }
  if (row.pending) entry.pending = true
  if (row.handoff) entry.handoff = true
  if (detail && row.data !== undefined) {
    if (size(row.data) < bytes / 2) entry.data = structuredClone(row.data) as ToolExecutionSuccess['value']
    else entry.dataTruncated = true
  }
  const fields = detail ? ['event', 'targetId', 'supersededBy', 'invalidatedBy', 'closedBy', 'layer', 't', 'by', 'topic', 'outcome', 'reason', 'location', 'revisit', 'ref', 'feel'] : ['topic', 'layer']
  for (const field of fields) {
    const value = row[field]
    if (typeof value !== 'string') continue
    const part = excerpt(value, detail ? 320 : 96)
    if (size(entry) + size(part) + field.length + 64 < bytes * 0.7) entry[field] = part
  }
  entry['概要'] = excerpt(row['概要'], bytes - size(entry) - 3)
  return entry
}

export function pendingPage(readLedger: MemoryView['ledger'], sessionId: string, ids: string[], consolidationRevision: string, limit = 20, cursor?: string) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error('待整理记录 limit 必须为 1–50')
  const page = (offset: number) => offset + '.' + revisionOf(JSON.stringify([sessionId, consolidationRevision, ids, limit, offset]))
  const offset = cursor === undefined ? 0 : Number(cursor.split('.')[0])
  if (cursor !== undefined && (!Number.isSafeInteger(offset) || offset < 1 || offset >= ids.length || cursor !== page(offset))) {
    throw new Error('待整理记录游标已失效，请从首页重新读取')
  }
  const entries = []
  let bytes = 0
  if (ids.length) {
    const ledger = readLedger()
    for (const entryId of ids.slice(offset, offset + limit)) {
      const row = ledger.entry(entryId)
      if (!row) throw new Error('待整理记录已变化，请重新读取')
      const item = {
        entryId, type: row.type, recordedAt: row.t, summary: excerpt(row['概要'], 768),
        ...(row.data === undefined ? {} : { data: structuredClone(row.data) }),
        ...(typeof row.topic === 'string' ? { topic: excerpt(row.topic, 160) } : {}),
      }
      bytes += size(item) + 1
      if (bytes > 16 * 1024) break
      entries.push(item)
    }
  }
  const next = offset + entries.length
  return { entries, total: ids.length, consolidationRevision, ...(next < ids.length ? { nextCursor: page(next) } : {}) }
}

export function recallMemory(view: MemoryView, moduleId: string, request: RecallRequest) {
  const query = request.action === 'recall' ? request.query.trim().toLowerCase() : undefined
  const targetId = request.action === 'detail' ? request.targetId : undefined
  const records = view.visible()
  const byId = new Map(records.map(row => [row.entryId, row]))
  const ledger = view.ledger().find(new Set(byId.keys()), query, targetId)
  const pointer = (row?: RecordSource) => row && row.seq >= 0 ? ({ kind: 'ledger' as const, moduleId, sessionId: row.sessionId, targetId: row.entryId }) : undefined
  const matches = (id: string, text: string) => targetId ? id === targetId : !!query && text.toLowerCase().includes(query)
  const learning: Entry[] = [], publications: Entry[] = []
  let reference: RetrievalReference | undefined
  let total = ledger.length
  if (request.action !== 'resume' && !(targetId && ledger.length)) {
    for (const row of view.learning().toReversed()) {
      if (!matches(row.id, row.text)) continue
      total++
      if (targetId) reference = pointer(records.find(record => record.sourceId === row.sourceId))
      if (learning.length < 3) learning.push({ id: row.id, type: 'learning', layer: row.layer, '概要': row.text })
    }
    const documents = targetId && learning.length ? [] : view.documents()
    for (const document of documents.toReversed()) {
      const { content, ...source } = document
      if (!matches(document.sourceId, content)) continue
      total++
      if (targetId) reference = { ...source, start: 0, end: Math.min(content.length, MAX_REFERENCE_CHARS) }
      if (publications.length < 3) publications.push({ id: document.sourceId, type: 'publication', '概要': content })
    }
  }
  if (targetId) {
    const row = ledger[0] ?? learning[0] ?? publications[0]
    if (!row) throw new Error('记忆不存在或来源不可用')
    if (ledger.length) reference = pointer(byId.get(targetId))
    const entry = compact(row, 4096 - size({ reference, entry: {} }), true)
    return { entry, ...(reference ? { reference } : {}) }
  }
  const entries = []
  const limit = request.action === 'resume' ? 1024 : 2048
  const selected: Entry[] = []
  for (let i = 0; i < 3; i++) {
    for (const row of [ledger[i], learning[i], publications[i]]) if (row && selected.length < 3) selected.push(row)
  }
  for (const row of selected) entries.push(compact(row, Math.floor((limit - 64) / selected.length), false))
  return { entries, total }
}
