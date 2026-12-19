import type { SoulKnowledgeOwner } from './soul-knowledge.ts'
import { findProjectEntries } from './soul-ledger.ts'
import { MAX_REFERENCE_CHARS } from '../engine/retrieval-reference.ts'
import type { RetrievalReference } from './module-retrieval.ts'

export type RecallRequest = { action: 'recall'; query: string } | { action: 'resume' } | { action: 'detail'; targetId: string }
type RecordSource = ReturnType<SoulKnowledgeOwner['records']>[number]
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
  const entry: Record<string, string> = { id: row.id, type: row.type, '概要': '' }
  const fields = detail ? ['layer', 't', 'topic', 'targetId', 'supersededBy', 'invalidatedBy', 'outcome', 'reason', 'location', 'revisit', 'ref', 'feel'] : ['topic', 'layer']
  for (const field of fields) {
    const value = row[field]
    if (typeof value !== 'string') continue
    const part = excerpt(value, detail ? 320 : 96)
    if (size(entry) + size(part) + field.length + 64 < bytes * 0.7) entry[field] = part
  }
  entry['概要'] = excerpt(row['概要'], bytes - size(entry) - 3)
  return entry
}

export function recallProject(owner: SoulKnowledgeOwner, dir: string,
  moduleId: string, sessionId: string, request: RecallRequest) {
  const query = request.action === 'recall' ? request.query.trim().toLowerCase() : undefined
  const targetId = request.action === 'detail' ? request.targetId : undefined
  const records = owner.records(dir, sessionId)
  const byId = new Map(records.map(row => [row.entryId, row]))
  const ledger = findProjectEntries(dir, new Set(byId.keys()), query, targetId)
  const pointer = (row?: RecordSource) => row && ({ kind: 'ledger' as const, moduleId, sessionId: row.sessionId, targetId: row.entryId })
  const matches = (id: string, text: string) => targetId ? id === targetId : !!query && text.toLowerCase().includes(query)
  const learning: Entry[] = [], publications: Entry[] = []
  let reference: RetrievalReference | undefined
  let total = ledger.length
  if (request.action !== 'resume' && !(targetId && ledger.length)) {
    for (const row of owner.learning(dir, sessionId).toReversed()) {
      if (!matches(row.id, row.text)) continue
      total++
      if (targetId) reference = pointer(records.find(record => record.sourceId === row.sourceId))
      if (learning.length < 3) learning.push({ id: row.id, type: 'learning', layer: row.layer, '概要': row.text })
    }
    const documents = targetId && learning.length ? [] : owner.publications(dir, sessionId)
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
    if (!row) throw new Error('项目记忆不存在或未授权')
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
