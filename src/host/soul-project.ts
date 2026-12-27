import { lstatSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { KnowledgeDocument } from './module-retrieval.ts'
import { revisionOf } from './module-write.ts'
import type { Binding, History, ProjectState } from './soul-binding.ts'
import type { createSoulEvidence, SoulAccess } from './soul-evidence.ts'
import { readLedgerIndex } from './soul-ledger.ts'
import { assertSourceRoot, identity, memoryRoot, readSource } from './soul-root.ts'

type Source = NonNullable<Binding['sources']>[number]
type Publication = NonNullable<Binding['publications']>[number]
type Learning = NonNullable<Binding['learning']>[number]
type Ledger = ReturnType<typeof readLedgerIndex>
export type ProjectView = ReturnType<ReturnType<typeof createSoulViews>['projectView']>

interface ViewContext {
  evidence: ReturnType<typeof createSoulEvidence>
  key(directory: string): string
  readBinding(directory: string, id: string): Binding
  scopeOf(value: ProjectState, sessionId: string): string | undefined
  conflicted(source: History): boolean
  sourceAvailability(id: string, available: boolean): void
}

export function createSoulViews({ evidence, key, readBinding, scopeOf, conflicted, sourceAvailability }: ViewContext) {
  const indexes = new WeakMap<Binding, { byId: Map<string, History>; bySession: Map<string, History[]>; recorded: Set<string> }>()
  const indexOf = (value: Binding) => {
    let index = indexes.get(value)
    if (!index) {
      const byId = new Map<string, History>(), bySession = new Map<string, History[]>()
      for (const row of value.histories ?? []) {
        byId.set(row.id, row)
        let rows = bySession.get(row.sessionId)
        if (!rows) { rows = []; bySession.set(row.sessionId, rows) }
        rows.push(row)
      }
      index = { byId, bySession, recorded: new Set(value.records?.map(row => row.sourceId)) }
      indexes.set(value, index)
    }
    return index
  }

  const accessFor = (value: Binding, sessionId: string, permissions?: SoulAccess) => {
    const project = scopeOf(value, sessionId)
    const participant = value.participants?.findLast(row => row.sessionId === sessionId)
    const memory = permissions?.memory ?? (participant?.parent ? 'delegated' : 'global')
    const evidence = permissions?.evidence ?? memory
    const permitted = (level: SoulAccess['memory'], ids?: string[]) => {
      const grants = level === 'delegated' ? new Set(ids) : undefined
      return (row: History | Source) => !row.revoked && (level === 'global' || grants?.has(row.id) === true)
    }
    const authorizedRoot = permitted(memory, participant?.grants)
    const evidenceRoot = permitted(evidence, participant?.evidenceGrants ?? participant?.grants)
    const local = (row: History) => row.sessionId === sessionId && (row.scope === 'general' || row.scope === project)
    const allowedSource = (row: History | Source) => 'seqs' in row && row.automatic
      ? local(row) || indexOf(value).recorded.has(row.id)
      : row.scope === 'general' || row.scope === project
    const authorized = (row: History | Source) => authorizedRoot(row) && allowedSource(row)
    const histories = (sessionIds?: ReadonlySet<string>) => {
      const candidates = sessionIds ? [...sessionIds].flatMap(id => indexOf(value).bySession.get(id) ?? []) : value.histories ?? []
      return candidates.filter(row => evidenceRoot(row) && allowedSource(row))
    }
    const boundary = memory === 'delegated' && participant?.parent ? participant.recordBoundary ?? 0 : undefined
    const evidenceBoundary = evidence === 'delegated' && participant?.parent ? participant.evidenceBoundary ?? participant.recordBoundary ?? 0 : undefined
    return { project, participant, local, allowedSource, authorized, authorizedRoot, histories, boundary, evidenceRoot, evidenceBoundary }
  }

  const recordView = (directory: string, value: Binding, authorized: (row: History) => boolean, sessionId?: string, boundary?: number, ledger = () => readLedgerIndex(directory)) => {
    const sourceAt = (id: string) => {
      const row = indexOf(value).byId.get(id)
      if (row && authorized(row) && !conflicted(row)) return row
    }
    let records: NonNullable<Binding['records']> | undefined
    const entryIds = new Set<string>(), sourceIds = new Set<string>()
    const visible = () => {
      if (records) return records
      if (!value.records?.length) return []
      const { origins, current } = ledger()
      records = value.records.filter((record, index) => {
        if (boundary !== undefined && index >= boundary && sessionId !== record.sessionId) return false
        const origin = origins.get(record.entryId), row = sourceAt(record.sourceId)
        return origin && origin.operation === record.operation && origin.sessionId === record.sessionId
          && origin.sourceId === record.sourceId && origin.scope === record.scope && origin.seq === record.seq && origin.version === record.version
          && row && row.scope === record.scope && row.sessionId === record.sessionId && row.versions[row.seqs.indexOf(record.seq)] === record.version
      })
      const allowed = new Set(records.map(record => record.entryId))
      records = records.map(row => {
        if (!current(row.entryId, allowed)) return row.pending ? { ...row, pending: false } : row
        entryIds.add(row.entryId); sourceIds.add(row.sourceId)
        return row
      })
      return records
    }
    const currentRecords = () => visible().filter(row => entryIds.has(row.entryId))
    const hasRecord = (id: string) => { visible(); return sourceIds.has(id) }
    return { visible, currentRecords, hasRecord, sourceAt, entryIds }
  }

  const projectView = (directory: string, sessionId: string) => {
    const id = key(directory)
    const { sessionIds, permissions, search } = evidence.assert(JSON.stringify([id, sessionId]))
    const value = readBinding(directory, id)
    const access = accessFor(value, sessionId, permissions)
    let index: Ledger | undefined
    const ledger = () => index ??= readLedgerIndex(directory)
    const { visible, currentRecords, hasRecord, sourceAt, entryIds } = recordView(directory, value, access.authorizedRoot, sessionId, access.boundary, ledger)
    const evidenceRecords = recordView(directory, value, access.evidenceRoot, sessionId, access.evidenceBoundary, ledger)
    const registered = (id: string, version: string) => {
      const row = sourceAt(id)
      return !!row && revisionOf(JSON.stringify(row)) === version
    }
    const files = (value.sources ?? []).filter(access.authorized)
    const byId = new Map(files.map(row => [row.id, row]))
    const loaded = new Map<string, KnowledgeDocument | undefined>()
    const read = (file: Source) => {
      if (!loaded.has(file.id)) {
        try { loaded.set(file.id, readSource(value, file)) }
        catch { loaded.set(file.id, undefined) }
        sourceAvailability(file.id, loaded.get(file.id) !== undefined)
      }
      return loaded.get(file.id)
    }
    let publications: Map<string, Publication> | undefined
    const validRef = (id: string): boolean => {
      visible()
      if (entryIds.has(id)) return true
      const file = byId.get(id)
      if (file) return !!read(file)
      const history = sourceAt(id)
      if (history) return !history.automatic || hasRecord(id)
      publications ??= new Map(value.publications?.map(row => [row.id, row]))
      const row = publications.get(id)
      return !!row && !!readPublication(row)
    }
    function readPublication(row: Publication): KnowledgeDocument | undefined {
      if (loaded.has(row.id)) return loaded.get(row.id)
      loaded.set(row.id, undefined)
      if (!value.continuity?.enabled) return
      if (!row.roots.length || !row.roots.every((id, index) => {
        const file = byId.get(id)
        if (file) return revisionOf(JSON.stringify(file)) === row.rootVersions[index] && !!read(file)
        return registered(id, row.rootVersions[index]!) && (!sourceAt(id)?.automatic || hasRecord(id))
      }) || !row.refs.every(validRef)) return
      try {
        const file = 'soul-publication-' + row.id + '.md'
        const root = row.path === file ? memoryRoot(directory) : value.root
        if (row.path !== file && row.path !== 'projects/' + file && row.path !== 'general/' + file) return
        if (row.path !== file) assertSourceRoot(value)
        const absolute = join(root, row.path)
        identity(dirname(absolute))
        const stat = lstatSync(absolute)
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) return
        const content = readFileSync(absolute, 'utf8')
        if (revisionOf(content) !== row.version) return
        const document: KnowledgeDocument = { kind: 'knowledge', moduleId: basename(directory), root: revisionOf(JSON.stringify([value.identity, value.moduleIdentity, value.generation ?? null])), path: row.path, scope: row.scope, sourceId: row.id, revision: row.version, content }
        loaded.set(row.id, document)
        return document
      } catch { return undefined }
    }
    const documents = (publicationsOnly = false, path?: string) => {
      const result: KnowledgeDocument[] = []
      if (!publicationsOnly) for (const file of files) {
        if (!access.authorized(file) || path !== undefined && file.path !== path) continue
        const document = read(file)
        if (document) result.push(document)
      }
      for (const row of value.publications ?? []) {
        if (path !== undefined && row.path !== path) continue
        const document = readPublication(row)
        if (document) result.push(document)
      }
      return result
    }
    const learning = (includeInactive = false, confirmedOnly = false) => {
      if (!includeInactive && !value.continuity?.enabled) return []
      const candidates = confirmedOnly ? value.learning?.filter(row => row.confirmation && (row.layer === 'core' || row.layer === 'locked')) : value.learning
      const learningById = new Map(candidates?.map(row => [row.id, row]))
      const validity = new Map<string, boolean>()
      const valid = (row: Learning): boolean => {
        const cached = validity.get(row.id)
        if (cached !== undefined) return cached
        validity.set(row.id, false)
        if (row.previous) {
          const previous = learningById.get(row.previous)
          if (!previous || previous.state !== 'adopted' || !valid(previous)) return false
        }
        if (row.evidence?.some(item => !registered(item.id, item.version))) return false
        if ((row.refs && !row.refs.every(validRef)) || (row.assessment && !row.assessment.counterRefs.every(validRef))) return false
        const result = registered(row.sourceId, row.sourceVersion) && sourceAt(row.sourceId)?.scope === row.scope && hasRecord(row.sourceId)
        validity.set(row.id, result)
        return result
      }
      if (includeInactive) {
        return structuredClone((value.learning ?? []).map(row => valid(row) ? row : { ...row, text: '[来源不可用，学习正文未展示]', ...(row.assessment ? { assessment: { ...row.assessment, reason: '[来源不可用，处理依据未展示]' } } : {}), inactiveReason: '来源撤权、缺失或版本变化；不生效，仅保留审阅元信息' }))
      }
      const rows = (candidates ?? []).filter(row => row.state === 'adopted' && valid(row))
      const replaced = new Set(rows.map(row => row.previous))
      return structuredClone(rows.filter(row => !replaced.has(row.id)))
    }
    const histories = () => access.histories(sessionIds).filter(item => {
      if (item.automatic && !access.local(item) && (search || !evidenceRecords.hasRecord(item.id))) return false
      if (item.seqs.some(seq => !evidence.includes(item.sessionId, seq))) throw new Error('当前证据集合已变化，请结束操作后重新准备')
      return !conflicted(item) && item.seqs.every(seq => {
        const reference = evidence.reference(item.sessionId, seq)
        return reference && (!item.automatic || reference.public)
      })
    })
    const sources = () => ({
      state: 'ready', documents: documents(), histories: structuredClone(histories()),
    })
    return { value, participant: access.participant, ledger, visible, currentRecords, evidenceRecords, validRef, sourceAt, documents, learning, histories, sources }
  }

  const reindex = (value: Binding) => {
    indexes.delete(value)
    indexOf(value)
  }
  return { projectView, recordView, accessFor, indexOf, reindex }
}
