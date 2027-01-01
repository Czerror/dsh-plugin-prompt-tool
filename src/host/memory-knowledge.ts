import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { createTargetQueue } from '../shared/target-queue.ts'
import { canonicalDirectory, directoryKey, revisionOf } from './module-write.ts'
import type { KnowledgeDocument, LoadRetrievalSession, RetrievalSession } from './module-retrieval.ts'
import { invalidateMemoryEntries, ledgerVersion } from './memory-ledger.ts'
import { pendingPage, recallMemory, type RecallRequest } from './memory-recall.ts'
import { openAssistedBudget } from './memory-assisted-budget.ts'
import { runModuleDataImport, type ModuleDataImportRequest } from './module-data-import.ts'
import type { BridgeValueMap } from '../shared/bridge-contract.ts'
import { definition, assessment, learning } from './memory-storage.ts'
import type { Binding, recorded } from './memory-storage.ts'
import { memoryView } from './memory-view.ts'
import { recordOrigin } from './memory-writing.ts'
import { bindingForRoot, ensureMemoryRoot, identity, memoryRoot, moduleStamp } from './memory-root.ts'

function continuityStatus(value?: Binding) {
  const enabled = value?.enabled !== false
  return { enabled, guidance: enabled ? '正在记录。' : '记录已暂停，可在模块设置中恢复。' }
}
export interface MemoryKnowledgeRequest {
  moduleId: string
  action: 'status' | 'enable' | 'disable' | 'learning-list' | 'learning-confirm' | 'learning-withdraw'
  expectedRevision?: string
  learningId?: string
}
export interface MemoryKnowledgeOwner {
  withModuleReplacement<T>(directory: string, signal: AbortSignal,
    replace: (handoff: { beforeCommit(): void; commit(): Promise<void> }) => Promise<T>): Promise<T>
  continuityEnabled(directory: string): boolean
  hasOverview(moduleId: string): boolean
  pendingCount(directory: string): number | undefined
  onOverviewChange(listener: () => void): () => void
  publications(directory: string): KnowledgeDocument[]
  assisted: Awaited<ReturnType<typeof openAssistedBudget>>
  onChange(listener: () => void): () => void
  status(directory: string, detail?: 'binding' | 'assisted'): { state: 'unbound' | 'bound' | 'unavailable'; binding?: Binding; assistedIdentity?: string; publicationCount?: number; revision?: string; continuity?: ReturnType<typeof continuityStatus>; reason?: string; entry: string }
  settings(directory: string): { view: BridgeValueMap['memoryKnowledge']; bindingRevision: string }
  importData(directory: string, request: ModuleDataImportRequest, signal: AbortSignal): ReturnType<typeof runModuleDataImport>
  readEvidence: LoadRetrievalSession
  learn(directory: string, request: { text: string; layer: string; ref: string; refs?: string[]; assessment?: z.infer<typeof assessment>; expectedRevision: string; previous?: string }, signal: AbortSignal, verify?: () => void): Promise<Record<string, unknown>>
  learning(directory: string): z.infer<typeof learning>[]
  manage(directory: string, request: MemoryKnowledgeRequest, sessionId: string, signal: AbortSignal, verify?: () => void): Promise<Record<string, unknown>>
  record(directory: string, sessionId: string, operation: string, commit: (source: ContinuitySource) => { entry: Record<string, unknown> & { id: string; event: string }; appended: boolean }, signal: AbortSignal, input?: { session: RetrievalSession; root?: RetrievalSession }): Promise<Record<string, unknown> & { appended: boolean; reference?: z.infer<typeof recorded> }>
  evidenceRecord(directory: string, entryId: string): z.infer<typeof recorded> | undefined
  records(directory: string): z.infer<typeof recorded>[]
  recall(directory: string, moduleId: string, request: RecallRequest): ReturnType<typeof recallMemory>
  pendingPage(directory: string, options: { limit?: number; cursor?: string }, signal: AbortSignal, verify: () => void): Promise<ReturnType<typeof pendingPage>>
  pendingEntryIds(directory: string, sessionId: string, ids: ReadonlySet<string>): string[]
  recording(directory: string): { persisted: number; pending: number }
  consolidate(directory: string, sessionId: string, request: {
    expectedRevision: string; text: string; refs: string[]; forget?: ReadonlySet<string>
    full?: { remaining: ReadonlySet<string>; previousPublications: number }
  }, signal: AbortSignal, verify?: () => void): Promise<Record<string, unknown>>
  dispose(): Promise<void>
}
export type ContinuitySource = Omit<z.infer<typeof recorded>, 'entryId' | 'pending'>

export async function openMemoryKnowledge(facility: DomainFacility, loadSession?: LoadRetrievalSession): Promise<MemoryKnowledgeOwner> {
  const assisted = await openAssistedBudget(facility)
  const changeListeners = new Set<() => void>()
  const overviewListeners = new Set<() => void>()
  const boundModuleIds = new Set<string>()
  const overviewCounts = new Map<string, { version: string; pending: number }>()
  const notifyOverview = () => {
    overviewCounts.clear()
    for (const listener of overviewListeners) { try { listener() } catch {} }
  }
  const domain = await facility.open(definition).catch(async error => {
    await assisted.dispose().catch(() => {})
    throw error
  })
  const table = domain.table('memories'), queue = createTargetQueue()
  let active = true
  const pending = new Set<Promise<unknown>>()
  const key = (directory: string) => directoryKey(canonicalDirectory(directory))
  const assertActive = () => { if (!active) throw new Error('共享记忆持久状态已释放') }
  const tracked = <T>(operation: Promise<T>): Promise<T> => {
    pending.add(operation)
    void operation.then(() => pending.delete(operation), () => pending.delete(operation))
    return operation
  }
  const readBinding = (directory: string, collection?: 'publications' | 'learning') => {
    assertActive()
    const value = table.get(revisionOf(key(directory)))
    if (collection && !value?.[collection]?.length) return
    return value && bindingForRoot(directory, value)
  }
  const initialRevision = (directory: string) => revisionOf(JSON.stringify([moduleStamp(directory), ledgerVersion(directory)]))
  const updated = (directory: string, value?: Binding): Binding => {
    const revision = revisionOf(randomUUID())
    return value ? { ...value, revision } : {
      directory: canonicalDirectory(directory), moduleIdentity: identity(directory), identity: identity(ensureMemoryRoot(directory)), revision,
    }
  }
  const notifySaved = (value: Binding) => {
    boundModuleIds.add(directoryKey(basename(value.directory)))
    notifyOverview()
    for (const listener of changeListeners) { try { listener() } catch {} }
  }
  const saveBinding = async (id: string, value: Binding) => {
    await table.put(id, value)
    notifySaved(value)
  }
  const viewOf = (directory: string) => memoryView(directory, readBinding(directory))
  const status = (directory: string, detail?: 'binding' | 'assisted'): ReturnType<MemoryKnowledgeOwner['status']> => {
    const entry = '/prompt-tool knowledge <JSON>'
    try {
      const value = readBinding(directory)
      const revision = value?.revision ?? initialRevision(directory)
      return {
        state: value ? 'bound' : 'unbound', revision, entry,
        ...(detail === 'binding' && value ? { binding: structuredClone(value) } : {}),
        ...(detail === 'assisted' && value ? { assistedIdentity: value.assistedIdentity ?? value.moduleIdentity, publicationCount: value.publications?.length ?? 0 } : {}),
        continuity: continuityStatus(value),
      }
    } catch (error) { return { state: 'unavailable', reason: String((error as Error).message), entry } }
  }
  const bindingHandoff = (directory: string, signal: AbortSignal) => {
    signal.throwIfAborted(); assertActive()
    const current = status(directory, 'binding')
    if (current.state === 'unavailable') throw new Error('记忆状态不可用：' + current.reason)
    const previous = current.binding
    return {
      signal, bindingRevision: previous?.revision,
      beforeCommit() {
        signal.throwIfAborted(); assertActive()
        const latest = status(directory)
        if (latest.state !== current.state || (previous && latest.revision !== previous.revision)) throw new Error('记忆状态或身份已变化，请重新预览')
      },
      async commit() {
        if (!previous) return
        signal.throwIfAborted(); assertActive()
        const next = { ...previous, moduleIdentity: identity(directory), identity: identity(memoryRoot(directory)), assistedIdentity: previous.assistedIdentity ?? previous.moduleIdentity, revision: revisionOf(randomUUID()) }
        if (!bindingForRoot(directory, next)) throw new Error('交接时模块身份已变化')
        await saveBinding(revisionOf(key(directory)), next)
      },
    }
  }
  const owner: MemoryKnowledgeOwner = {
    continuityEnabled(directory) {
      try { return continuityStatus(readBinding(directory)).enabled } catch { return false }
    },
    hasOverview(moduleId) { return active && boundModuleIds.has(directoryKey(moduleId)) },
    pendingCount(directory) {
      const value = readBinding(directory)
      const version = (value?.revision ?? '') + ledgerVersion(directory)
      const cached = overviewCounts.get(directory)
      if (cached?.version === version) return cached.pending
      const pending = memoryView(directory, value).visible().filter(row => row.pending).length
      if (overviewCounts.size >= 8) overviewCounts.delete(overviewCounts.keys().next().value!)
      overviewCounts.set(directory, { version, pending })
      return pending
    },
    onOverviewChange(listener) { overviewListeners.add(listener); return () => { overviewListeners.delete(listener) } },
    publications(directory) {
      const value = readBinding(directory, 'publications')
      return value ? memoryView(directory, value).documents() : []
    },
    readEvidence: loadSession ?? (async () => undefined),
    assisted,
    onChange(listener) { changeListeners.add(listener); return () => { changeListeners.delete(listener) } },
    status,
    settings(directory) {
      const value = readBinding(directory)
      const bindingRevision = value?.revision ?? initialRevision(directory)
      const revision = revisionOf(JSON.stringify([moduleStamp(directory), bindingRevision]))
      return { bindingRevision, view: { revision, enabled: continuityStatus(value).enabled } }
    },
    importData(directory, request, signal) {
      return tracked(queue.run(key(directory), () => runModuleDataImport(directory, request, bindingHandoff(directory, signal))))
    },
    withModuleReplacement(directory, signal, replace) {
      return tracked(queue.run(key(directory), () => replace(bindingHandoff(directory, signal))))
    },
    learning(directory) {
      const value = readBinding(directory, 'learning')
      return value ? memoryView(directory, value).learning() : []
    },
    recall(directory, moduleId, request) {
      return recallMemory(viewOf(directory), moduleId, request)
    },
    async learn(directory, request, signal, verify) {
      const parsed = z.object({ text: z.string().min(1).max(2048), layer: learning.shape.layer, ref: z.string(), refs: z.array(z.string()).max(200).optional(), assessment: assessment.optional(), expectedRevision: z.string(), previous: z.string().optional() }).strict().parse(request)
      return tracked(queue.run(key(directory), async () => {
        signal.throwIfAborted(); verify?.()
        const value = readBinding(directory)
        if (!continuityStatus(value).enabled || (value?.revision ?? initialRevision(directory)) !== parsed.expectedRevision) throw new Error('学习版本冲突或记录已暂停')
        const view = memoryView(directory, value)
        if (!view.currentRecords().some(row => row.entryId === parsed.ref)) throw new Error('学习必须引用有效正式记录')
        if (parsed.previous && !view.learning().some(row => row.id === parsed.previous && row.layer === parsed.layer)) throw new Error('被替换学习不存在或不适用')
        const refs = [...new Set([parsed.ref, ...(parsed.refs ?? [])])]
        if (!refs.every(view.validRef) || parsed.assessment?.counterRefs?.some(id => !view.validRef(id))) throw new Error('学习引用已失效')
        const id = revisionOf(JSON.stringify([refs, parsed.text, parsed.layer, parsed.previous, parsed.assessment]))
        const previous = value?.learning?.find(item => item.id === id)
        if (previous) return structuredClone(previous)
        const row = learning.parse({
          id, refs, text: parsed.text, layer: parsed.layer,
          state: parsed.assessment?.decision === 'adopt' ? 'adopted' : 'candidate',
          ...(parsed.assessment ? { assessment: parsed.assessment } : {}), ...(parsed.previous ? { previous: parsed.previous } : {}),
        })
        const next = updated(directory, value)
        next.learning = [...(next.learning ?? []), row]
        await saveBinding(revisionOf(key(directory)), next)
        return row
      }))
    },
    evidenceRecord(directory, entryId) {
      return viewOf(directory).visible().find(row => row.entryId === entryId)
    },
    records(directory) { return viewOf(directory).visible() },
    pendingPage(directory, { limit, cursor }, signal, verify) {
      return tracked(queue.run(key(directory), () => {
        signal.throwIfAborted(); verify()
        const value = readBinding(directory), view = memoryView(directory, value)
        const ids = view.visible().filter(row => row.pending).map(row => row.entryId)
        return pendingPage(view.ledger, ids, value?.revision ?? initialRevision(directory), limit, cursor)
      }))
    },
    pendingEntryIds(directory, sessionId, ids) {
      const value = readBinding(directory)
      if (!continuityStatus(value).enabled) return []
      return memoryView(directory, value).visible().filter(row => row.pending && row.sessionId === sessionId && ids.has(row.entryId)).map(row => row.entryId)
    },
    async consolidate(directory, sessionId, request, signal, verify) {
      const { forget, text, full } = request
      if (!Array.isArray(request.refs) || !request.refs.length || request.refs.length > 200 || request.refs.some(ref => typeof ref !== 'string' || ref.length > 256) || typeof request.expectedRevision !== 'string') throw new Error('整理引用非法、缺失或超限')
      const refs = [...new Set(request.refs.filter(ref => !forget?.has(ref)))]
      if (typeof text !== 'string' || Boolean(text.trim()) !== Boolean(refs.length) || Buffer.byteLength(text) > 1024 * 1024) throw new Error('整理正文非法、缺失或超限')
      return tracked(queue.run(key(directory), async () => {
        signal.throwIfAborted(); verify?.()
        const value = readBinding(directory), view = memoryView(directory, value)
        const revision = value?.revision ?? initialRevision(directory)
        const id = revisionOf(JSON.stringify([request.expectedRevision, text, refs, [...forget ?? []], !!full]))
        const pending = view.currentRecords().filter(row => full ? full.remaining.has(row.entryId) : row.pending)
        const progress = (processed: number, version = revision) => ({ processed, remaining: pending.length - processed, revision: version })
        if (value?.publications?.some(row => row.id === id)) {
          return { state: view.validRef(id) ? 'published' : 'inactive', candidateId: id, ...progress(0) }
        }
        if (!continuityStatus(value).enabled || revision !== request.expectedRevision) throw new Error('整理版本冲突或记录已暂停')
        if (!request.refs.every(view.validRef)) throw new Error('整理引用不存在或已失效')
        const batch = new Set(request.refs)
        const processed = pending.filter(row => batch.has(row.entryId)).length
        if ((full || forget?.size) && processed !== batch.size) throw new Error('本批包含不在整理范围内的记录')
        if (forget && [...forget].some(ref => !batch.has(ref))) throw new Error('删除目标不在本批待整理记录中')
        if (!processed) return { state: 'no-work', ...progress(0) }
        const next = updated(directory, value)
        if (full && next.publications) {
          // 摘要只能引用更早的摘要。按发布顺序传递未覆盖状态，保留跨批引用。
          const uncovered = new Set(pending.filter(row => !batch.has(row.entryId)).map(row => row.entryId))
          next.publications = next.publications.map((row, index) => {
            if (index >= full.previousPublications) return row
            if (row.refs.some(ref => uncovered.has(ref))) uncovered.add(row.id)
            else if (!row.archived) return { ...row, archived: true }
            return row
          })
        }
        const path = 'publication-' + id + '.md'
        const row = refs.length ? { id, version: revisionOf(text), refs } : undefined
        if (row) {
          const absolute = join(memoryRoot(directory), path)
          try { writeFileSync(absolute, text, { flag: 'wx', encoding: 'utf8' }) }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
            const stat = lstatSync(absolute)
            if (!stat.isFile() || stat.isSymbolicLink() || readFileSync(absolute, 'utf8') !== text) throw new Error('候选版本已被替换，不能覆盖')
          }
          next.publications = [...(next.publications ?? []), row]
        }
        try { await table.put(revisionOf(key(directory)), next) }
        catch (error) {
          if (!row) throw error
          return { state: 'candidate', candidateId: id, path, persisted: true, active: false, error: String(error), recovery: '候选已保存但未生效；使用同一正文、引用及预期版本重验，不能覆盖新版本' }
        }
        // 先发布保留内容，避免摘要保存失败时丢失原记录。
        try {
          if (forget?.size) invalidateMemoryEntries(directory, forget, { sessionId, signal })
        } catch (error) {
          if (!row || signal.aborted) throw error
          return { state: 'failed', reason: '摘要已发布，未能移除的记录仍然有效。', ...progress(row.refs.length, next.revision) }
        } finally { notifySaved(next) }
        return { state: 'published', ...(row && { candidateId: id, reference: row }), ...progress(processed, next.revision) }
      }))
    },
    recording(directory) {
      const records = viewOf(directory).visible()
      return { persisted: records.length, pending: records.filter(row => row.pending).length }
    },
    async record(directory, sessionId, operation, commit, signal, input) {
      const origin = recordOrigin(sessionId, operation, input)
      return tracked(queue.run(key(directory), async () => {
        signal.throwIfAborted()
        const value = readBinding(directory)
        const continuity = continuityStatus(value)
        if (!continuity.enabled) throw new Error(continuity.guidance)
        const initial = value ? undefined : updated(directory)
        const result = commit(origin)
        try {
          const reference = result.appended
            ? { ...origin, entryId: result.entry.id, pending: result.entry.event !== 'invalidate' }
            : memoryView(directory, value).visible().find(row => row.entryId === result.entry.id)
          if (!reference) throw new Error('账本未包含本次记录')
          // 首笔可能已落账但未写入模块状态。重放时仅补齐缺失的状态。
          if (result.appended || initial) await saveBinding(revisionOf(key(directory)), initial ?? updated(directory, value))
          return { ...result, persisted: true, reference, derived: { state: reference.pending ? 'pending' : 'processed' } }
        } catch (error) {
          return { ...result, persisted: true, derived: { state: 'failed', error: String(error), recovery: '记录已保存，可从账本读取，请勿重复写入' } }
        }
      }))
    },
    async manage(directory, request, sessionId, signal, verify) {
      return tracked(queue.run(key(directory), async () => {
        signal.throwIfAborted(); verify?.()
        if (request.moduleId !== basename(directory)) throw new Error('记忆请求与模块不匹配')
        const selection = request.action === 'learning-confirm' || request.action === 'learning-withdraw'
        const fields = ['moduleId', 'action', 'expectedRevision', ...(selection ? ['learningId'] : [])]
        if (Object.keys(request).some(field => !fields.includes(field))) throw new Error('记忆请求含未知字段')
        const value = readBinding(directory)
        const revision = value?.revision ?? initialRevision(directory)
        if (request.action === 'status') return { revision, continuity: continuityStatus(value) }
        if (request.action === 'learning-list') {
          const state = memoryView(directory, value).learningState()
          return { learning: state.list(), active: state.active(), revision }
        }
        if (request.expectedRevision !== revision) throw new Error('记忆状态版本冲突，请重新查询')
        if (!selection && request.action !== 'enable' && request.action !== 'disable') throw new Error('记忆操作无效')
        if (!selection && continuityStatus(value).enabled === (request.action === 'enable')) return { state: 'persisted', revision }
        const next = updated(directory, value)
        if (selection) {
          next.learning = structuredClone(next.learning)
          const row = next.learning?.find(row => row.id === request.learningId)
          if (!row) throw new Error('学习不存在')
          if (request.action === 'learning-confirm') {
            if (!continuityStatus(value).enabled) throw new Error('记录已暂停')
            if (row.state !== 'candidate') throw new Error('只有候选可以确认')
            const reason = memoryView(directory, value).learningState().inactiveReason(row)
            if (reason) throw new Error(reason)
            row.state = 'adopted'
            row.confirmation = { sessionId, revision }
          } else {
            if (row.state === 'withdrawn') return { state: 'persisted', revision }
            row.state = 'withdrawn'
            const disabled = new Set([row.id])
            for (const item of next.learning ?? []) if (item.previous && disabled.has(item.previous)) { item.state = row.state; disabled.add(item.id) }
          }
        } else next.enabled = request.action === 'enable'
        await saveBinding(revisionOf(key(directory)), next)
        return { state: 'persisted', revision: next.revision }
      }))
    },
    async dispose() {
      active = false
      for (const listener of changeListeners) { try { listener() } catch {} }
      notifyOverview(); overviewListeners.clear(); changeListeners.clear()
      await Promise.allSettled(pending); await assisted.dispose(); await domain.close()
    },
  }
  for (const [, value] of table.entries()) boundModuleIds.add(directoryKey(basename(value.directory)))
  return owner
}
