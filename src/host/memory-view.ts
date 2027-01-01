import { lstatSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { KnowledgeDocument } from './module-retrieval.ts'
import { revisionOf } from './module-write.ts'
import type { z } from 'zod'
import type { Binding, recorded } from './memory-storage.ts'
import { readLedgerIndex } from './memory-ledger.ts'
import { identity, memoryRoot } from './memory-root.ts'

type Publication = NonNullable<Binding['publications']>[number]
type Learning = NonNullable<Binding['learning']>[number]

export type MemoryView = ReturnType<typeof memoryView>

export function memoryOverview(directory: string) {
  return readLedgerIndex(directory).overview()
}

export function memoryView(directory: string, value?: Binding) {
  const index = readLedgerIndex(directory)
  const completed = new Set(value?.publications?.flatMap(row => row.archived ? [] : row.refs))
  const records: z.infer<typeof recorded>[] = []
  for (const [entryId, origin] of index.origins) {
    if (origin) records.push({ ...origin, entryId, pending: !completed.has(entryId) })
    else {
      const row = index.entry(entryId)!
      records.push({ entryId, operation: entryId, sessionId: row.by, rootSessionId: row.by,
        seq: -1, time: Date.parse(row.t), version: '', pending: !completed.has(entryId) })
    }
  }
  const current = records.filter(row => {
    if (index.current(row.entryId)) return true
    row.pending = false
    return false
  })
  const entryIds = new Set(current.map(row => row.entryId))
  const loaded = new Map<string, KnowledgeDocument | undefined>()
  // 归档摘要退出检索，学习和其他摘要仍按原引用核验。
  const publications = new Map(value?.publications?.map(row => [row.id, row]))
  const validRef = (id: string): boolean => {
    if (entryIds.has(id)) return true
    const row = publications.get(id)
    return !!row && !!readPublication(row)
  }
  function readPublication(row: Publication): KnowledgeDocument | undefined {
    if (loaded.has(row.id)) return loaded.get(row.id)
    loaded.set(row.id, undefined)
    if (!value || !row.refs.every(validRef)) return
    try {
      const path = 'publication-' + row.id + '.md'
      const absolute = join(memoryRoot(directory), path)
      identity(dirname(absolute))
      const stat = lstatSync(absolute)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) return
      const content = readFileSync(absolute, 'utf8')
      if (revisionOf(content) !== row.version) return
      const document: KnowledgeDocument = { kind: 'knowledge', moduleId: basename(directory), root: value.identity, path, scope: 'general', sourceId: row.id, revision: row.version, content }
      loaded.set(row.id, document)
      return document
    } catch { return undefined }
  }
  const documents = () => {
    const result: KnowledgeDocument[] = []
    for (const row of value?.publications ?? []) {
      if (row.archived) continue
      const document = readPublication(row)
      if (document) result.push(document)
    }
    return result
  }

  const learningState = () => {
    const candidates = value?.learning ?? []
    const adopted = new Set<string>(), active = new Set<string>()
    const valid = (row: Learning) => (!row.previous || adopted.has(row.previous))
      && row.refs.every(validRef) && !row.assessment?.counterRefs?.some(id => !validRef(id))
    // 替换只引用更早的学习项。一次遍历即可排除失效分支，保留有效前项。
    for (const row of candidates) {
      if (row.state !== 'adopted' || !valid(row)) continue
      if (row.previous && !active.delete(row.previous)) continue
      adopted.add(row.id)
      active.add(row.id)
    }
    const inactiveReason = (row: Learning) => {
      if (!valid(row)) return '所引记录已失效'
      if (row.state === 'candidate' && row.previous && !active.has(row.previous)) return '被替换学习已变化'
    }
    const list = () => structuredClone(candidates.map(row => {
      const reason = inactiveReason(row)
      return reason ? { ...row, inactiveReason: reason } : row
    }))
    return { list, inactiveReason, active: () => structuredClone(candidates.filter(row => active.has(row.id))) }
  }
  return { ledger: () => index, visible: () => records, currentRecords: () => current, validRef, documents,
    learning: () => learningState().active(), learningState }
}
