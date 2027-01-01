import { lstatSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { KnowledgeDocument } from './module-retrieval.ts'
import { revisionOf } from './module-write.ts'
import type { Binding } from './memory-storage.ts'
import { readLedgerIndex } from './memory-ledger.ts'
import { identity, memoryRoot } from './memory-root.ts'

type Publication = NonNullable<Binding['publications']>[number]
type Learning = NonNullable<Binding['learning']>[number]

export type MemoryView = ReturnType<typeof memoryView>

export function exclusions(value?: Binding) {
  return new Set([...(value?.excluded ?? []), ...(value?.histories ?? []).filter(item => item.revoked).map(item => item.id)])
}

// 旧账的撤回状态只存在原模块中，复制旧文件时无法恢复这部分记录。
function retained(value?: Binding, excluded = exclusions(value)) {
  return (source?: { sourceId: string }) => !source || !excluded.has(source.sourceId)
    && (source.sourceId.startsWith('entry:') || !!value && value.legacy !== false)
}

export function memoryOverview(directory: string, value?: Binding) {
  return readLedgerIndex(directory).overview(retained(value))
}

export function memoryView(directory: string, value?: Binding) {
  const excluded = exclusions(value)
  const included = retained(value, excluded)
  const index = readLedgerIndex(directory)
  const completed = new Set(value?.processed ?? value?.records?.filter(row => !row.pending).map(row => row.entryId))
  const records: NonNullable<Binding['records']> = []
  for (const [entryId, origin] of index.origins) {
    if (!included(origin)) continue
    if (origin) records.push({ ...origin, entryId, pending: !completed.has(entryId) })
    else {
      const row = index.entry(entryId)!
      records.push({ entryId, operation: entryId, sourceId: entryId, sessionId: row.by, rootSessionId: row.by,
        seq: -1, time: Date.parse(row.t), version: '', pending: !completed.has(entryId) })
    }
  }
  const current = records.filter(row => {
    if (index.current(row.entryId)) return true
    row.pending = false
    return false
  })
  const entryIds = new Set(current.map(row => row.entryId))
  const sourceIds = new Set(current.map(row => row.sourceId))
  const loaded = new Map<string, KnowledgeDocument | undefined>()
  const publications = new Map(value?.publications?.map(row => [row.id, row]))
  const validRef = (id: string): boolean => {
    if (entryIds.has(id)) return true
    const row = publications.get(id)
    return !!row && !!readPublication(row)
  }
  function readPublication(row: Publication): KnowledgeDocument | undefined {
    if (loaded.has(row.id)) return loaded.get(row.id)
    loaded.set(row.id, undefined)
    if (!value || row.roots?.some(id => excluded.has(id))) return
    // 旧摘要可能同时引用手动选取的历史片段，已发布的正文不再依赖原文可用性。
    if (!row.refs.every(ref => row.roots?.includes(ref) || validRef(ref))) return
    try {
      if (row.path !== 'publication-' + row.id + '.md' && row.path !== 'soul-publication-' + row.id + '.md') return
      const absolute = join(memoryRoot(directory), row.path)
      identity(dirname(absolute))
      const stat = lstatSync(absolute)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) return
      const content = readFileSync(absolute, 'utf8')
      if (revisionOf(content) !== row.version) return
      const document: KnowledgeDocument = { kind: 'knowledge', moduleId: basename(directory), root: revisionOf(JSON.stringify([value.identity, value.moduleIdentity, value.generation])), path: row.path, scope: 'general', sourceId: row.id, revision: row.version, content }
      loaded.set(row.id, document)
      return document
    } catch { return undefined }
  }
  const documents = () => {
    const result: KnowledgeDocument[] = []
    for (const row of value?.publications ?? []) {
      const document = readPublication(row)
      if (document) result.push(document)
    }
    return result
  }

  const learning = (includeInactive = false) => {
    const candidates = value?.learning ?? []
    const learningById = new Map(candidates.map(row => [row.id, row]))
    const validity = new Map<string, boolean>()
    const valid = (row: Learning): boolean => {
      const cached = validity.get(row.id)
      if (cached !== undefined) return cached
      validity.set(row.id, false)
      if (row.previous) {
        const previous = learningById.get(row.previous)
        if (!previous || previous.state !== 'adopted' || !valid(previous)) return false
      }
      if (row.evidence?.some(item => excluded.has(item.id))) return false
      const validEvidence = (id: string) => row.evidence?.some(item => item.id === id) || validRef(id)
      if (row.refs && !row.refs.every(validEvidence) || row.assessment?.counterRefs && !row.assessment.counterRefs.every(validEvidence)) return false
      const result = sourceIds.has(row.sourceId)
      validity.set(row.id, result)
      return result
    }
    if (includeInactive) return structuredClone(candidates.map(row => valid(row) ? row : {
      ...row, text: '', assessment: undefined, inactiveReason: '所引记录已失效',
    }))
    const rows = candidates.filter(row => row.state === 'adopted' && valid(row))
    const replaced = new Set(rows.map(row => row.previous))
    return structuredClone(rows.filter(row => !replaced.has(row.id)))
  }
  return { ledger: () => index, visible: () => records, currentRecords: () => current, validRef, documents, learning }
}
