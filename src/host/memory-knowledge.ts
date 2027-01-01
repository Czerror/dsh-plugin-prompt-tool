import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { createTargetQueue } from '../shared/target-queue.ts'
import { canonicalDirectory, directoryKey, revisionOf } from './module-write.ts'
import type { KnowledgeDocument, LoadRetrievalSession, RetrievalSession } from './module-retrieval.ts'
import { ledgerVersion } from './memory-ledger.ts'
import { pendingPage, recallMemory, type RecallRequest } from './memory-recall.ts'
import { openAssistedBudget } from './memory-assisted-budget.ts'
import { installModulePackage } from './module-package.ts'
import { runModuleDataImport, type ModuleDataImportRequest } from './module-data-import.ts'
import type { AssetFile, AssetImportRequest } from '../shared/asset-transfer.ts'
import type { BridgeValueMap } from '../shared/bridge-contract.ts'
import { definition, assessment, learning } from './memory-storage.ts'
import type { Binding, ContinuityState, recorded } from './memory-storage.ts'
import { memoryView, memoryOverview, exclusions } from './memory-view.ts'
import { recordOrigin } from './memory-writing.ts'
import { bindingForRoot, ensureMemoryRoot, identity, memoryRoot, moduleStamp } from './memory-root.ts'

interface MemoryScope { directory: string; sessionId: string }
function continuityStatus(value?: ContinuityState) {
  const enabled = value?.continuity?.enabled !== false
  return { enabled, guidance: enabled ? '正在记录。' : '记录已暂停，可在模块设置中恢复。' }
}
export interface MemoryKnowledgeRequest {
  moduleId: string
  action: 'status' | 'enable' | 'disable' | 'learning-list' | 'learning-confirm' | 'learning-withdraw'
  expectedRevision?: string
  sourceId?: string
}
export interface MemoryKnowledgeOwner {
  withModuleReplacement<T>(directory: string, signal: AbortSignal, expectedRevision: string | null | undefined,
    replace: (handoff: { beforeCommit(): void; commit(): Promise<void> }) => Promise<T>): Promise<T>
  continuityEnabled(directory: string): boolean
  hasOverview(moduleId: string): boolean
  pendingCount(directory: string): number | undefined
  overview(directory: string): ReturnType<typeof memoryOverview>
  onOverviewChange(listener: () => void): () => void
  publications(directory: string): KnowledgeDocument[]
  assisted: Awaited<ReturnType<typeof openAssistedBudget>>
  onChange(listener: () => void): () => void
  status(directory: string): { state: 'unbound' | 'bound' | 'unavailable'; binding?: Binding; revision?: string; continuity?: ReturnType<typeof continuityStatus>; consolidationRevision?: string; learningRevision?: string; reason?: string; entry: string }
  settings(directory: string): { view: BridgeValueMap['memoryKnowledge']; bindingRevision: string }
  upgrade(directory: string, files: AssetFile[], request: AssetImportRequest, expectedBindingRevision: string | null, signal: AbortSignal): Promise<{ id: string; backupPath?: string }>
  importData(directory: string, request: ModuleDataImportRequest, signal: AbortSignal): ReturnType<typeof runModuleDataImport>
  readEvidence: LoadRetrievalSession
  learn(directory: string, request: { text: string; layer: string; ref: string; refs?: string[]; assessment?: z.infer<typeof assessment>; expectedRevision: string; previous?: string }, signal: AbortSignal, verify?: () => void): Promise<Record<string, unknown>>
  learning(directory: string): z.infer<typeof learning>[]
  manage(directory: string, request: MemoryKnowledgeRequest, sessionId: string, signal: AbortSignal, verify?: () => void): Promise<Record<string, unknown>>
  record(directory: string, sessionId: string, operation: string, commit: (source: ContinuitySource) => { entry: Record<string, unknown> }, signal: AbortSignal, input?: { session: RetrievalSession; root?: RetrievalSession }): Promise<Record<string, unknown> & { reference?: z.infer<typeof recorded> }>
  evidenceRecord(directory: string, entryId: string): z.infer<typeof recorded> | undefined
  records(directory: string): z.infer<typeof recorded>[]
  recall(directory: string, moduleId: string, request: RecallRequest): ReturnType<typeof recallMemory>
  pendingPage(scope: MemoryScope, options: { limit?: number; cursor?: string }, signal: AbortSignal, verify: () => void): Promise<ReturnType<typeof pendingPage>>
  pendingEntryIds(directory: string, sessionId: string, ids: ReadonlySet<string>): string[]
  recording(directory: string): { persisted: number; pending: number; derivedFailed: number }
  consolidate(directory: string, sessionId: string, request: { expectedRevision: string; text: string; refs: string[] }, signal: AbortSignal, verify?: () => void): Promise<Record<string, unknown>>
  dispose(): Promise<void>
}
export interface ContinuitySource { sourceId: string; sessionId: string; seq: number; time: number; version: string; operation: string; rootSessionId: string; rootMessageId?: string }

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
  const initialize = (directory: string): Binding => ({
    directory: canonicalDirectory(directory), moduleIdentity: identity(directory), identity: identity(ensureMemoryRoot(directory)),
    generation: randomUUID(), revision: initialRevision(directory), legacy: false,
    continuity: { enabled: true, enabledAt: Date.now(), generation: randomUUID() },
  })
  const saveBinding = async (id: string, value: Binding) => {
    if (value.histories) {
      value.excluded = [...exclusions(value)]
      delete value.histories
    }
    if (value.records) {
      value.processed = value.records.filter(row => !row.pending).map(row => row.entryId)
      delete value.records
    }
    await table.put(id, value)
    boundModuleIds.add(directoryKey(basename(value.directory)))
    notifyOverview()
    for (const listener of changeListeners) { try { listener() } catch {} }
    return value.revision
  }
  const viewOf = (directory: string) => memoryView(directory, readBinding(directory))
  const status = (directory: string): ReturnType<MemoryKnowledgeOwner['status']> => {
    const entry = '/prompt-tool knowledge <JSON>'
    try {
      const value = readBinding(directory)
      const revision = value?.revision ?? initialRevision(directory)
      return {
        state: value ? 'bound' : 'unbound', binding: structuredClone(value), revision, entry,
        continuity: continuityStatus(value), consolidationRevision: revision, learningRevision: revision,
      }
    } catch (error) { return { state: 'unavailable', reason: String((error as Error).message), entry } }
  }
  const bindingHandoff = (directory: string, signal: AbortSignal) => {
    signal.throwIfAborted(); assertActive()
    const current = status(directory)
    if (current.state === 'unavailable') throw new Error('记忆状态不可用：' + current.reason)
    const previous = current.binding
    return {
      signal, bindingRevision: previous?.revision,
      beforeCommit() {
        signal.throwIfAborted(); assertActive()
        const latest = status(directory)
        if (latest.state !== current.state || latest.binding?.revision !== previous?.revision) throw new Error('记忆状态或身份已变化，请重新预览')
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
    overview(directory) { return memoryOverview(directory, readBinding(directory)) },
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
    withModuleReplacement(directory, signal, expectedRevision, replace) {
      return tracked(queue.run(key(directory), () => {
        const handoff = bindingHandoff(directory, signal)
        if (expectedRevision !== undefined && (handoff.bindingRevision ?? null) !== expectedRevision) throw new Error('升级记忆状态已变化，请重新预览')
        return replace(handoff)
      }))
    },
    upgrade(directory, files, request, expectedBindingRevision, signal) {
      return installModulePackage(dirname(directory), files, request, { preserveAssets: true, signal, knowledge: () => owner, expectedBindingRevision })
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
        const record = view.currentRecords().find(row => row.entryId === parsed.ref)
        if (!record) throw new Error('学习必须引用有效正式记录')
        if (parsed.previous && !view.learning().some(row => row.id === parsed.previous && row.layer === parsed.layer)) throw new Error('被替换学习不存在或不适用')
        const refs = [...new Set([parsed.ref, ...(parsed.refs ?? [])])]
        if (!refs.every(view.validRef) || parsed.assessment?.counterRefs?.some(id => !view.validRef(id))) throw new Error('学习引用已失效')
        const id = revisionOf(JSON.stringify([refs, parsed.text, parsed.layer, parsed.previous, parsed.assessment]))
        const previous = value?.learning?.find(item => item.id === id)
        if (previous) return structuredClone(previous)
        const row = learning.parse({
          id, refs, text: parsed.text, layer: parsed.layer, sourceId: record.sourceId,
          state: parsed.assessment?.decision === 'adopt' ? 'adopted' : 'candidate',
          ...(parsed.assessment ? { assessment: parsed.assessment } : {}), ...(parsed.previous ? { previous: parsed.previous } : {}),
        })
        const next = value ?? initialize(directory)
        await saveBinding(revisionOf(key(directory)), { ...next, learning: [...(next.learning ?? []), row], revision: revisionOf(randomUUID()) })
        return row
      }))
    },
    evidenceRecord(directory, entryId) {
      return viewOf(directory).visible().find(row => row.entryId === entryId)
    },
    records(directory) { return viewOf(directory).visible() },
    pendingPage({ directory, sessionId }, { limit, cursor }, signal, verify) {
      return tracked(queue.run(key(directory), () => {
        signal.throwIfAborted(); verify()
        const value = readBinding(directory), view = memoryView(directory, value)
        const ids = view.visible().filter(row => row.pending).map(row => row.entryId)
        return pendingPage(view.ledger, sessionId, ids, value?.revision ?? initialRevision(directory), limit, cursor)
      }))
    },
    pendingEntryIds(directory, sessionId, ids) {
      const value = readBinding(directory)
      if (!continuityStatus(value).enabled) return []
      return memoryView(directory, value).visible().filter(row => row.pending && row.sessionId === sessionId && ids.has(row.entryId)).map(row => row.entryId)
    },
    async consolidate(directory, sessionId, request, signal, verify) {
      if (typeof request.text !== 'string' || !request.text.trim() || Buffer.byteLength(request.text) > 1024 * 1024 || !Array.isArray(request.refs) || !request.refs.length || request.refs.length > 200 || request.refs.some(ref => typeof ref !== 'string' || ref.length > 256) || typeof request.expectedRevision !== 'string') throw new Error('整理正文或引用非法、缺失或超限')
      return tracked(queue.run(key(directory), async () => {
        signal.throwIfAborted(); verify?.()
        const value = readBinding(directory), view = memoryView(directory, value)
        const revision = value?.revision ?? initialRevision(directory)
        const id = revisionOf(JSON.stringify([sessionId, request.expectedRevision, request.text, request.refs]))
        const pending = view.currentRecords().filter(row => row.pending)
        const progress = (processed: number, version = revision) => ({ processed, remaining: pending.length - processed, consolidationRevision: version })
        if (value?.publications?.some(row => row.id === id)) {
          return { state: view.validRef(id) ? 'published' : 'inactive', candidateId: id, ...progress(0) }
        }
        if (!continuityStatus(value).enabled || revision !== request.expectedRevision) throw new Error('整理版本冲突或记录已暂停')
        if (!request.refs.every(view.validRef)) throw new Error('整理引用不存在或已失效')
        const refs = new Set(request.refs)
        const processed = pending.filter(row => refs.has(row.entryId)).map(row => row.entryId)
        if (!processed.length) return { state: 'no-work', ...progress(0) }
        const next = structuredClone(value ?? initialize(directory))
        const path = 'publication-' + id + '.md', root = memoryRoot(directory)
        const absolute = join(root, path)
        try { writeFileSync(absolute, request.text, { flag: 'wx', encoding: 'utf8' }) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          const stat = lstatSync(absolute)
          if (!stat.isFile() || stat.isSymbolicLink() || readFileSync(absolute, 'utf8') !== request.text) throw new Error('候选版本已被替换，不能覆盖')
        }
        try {
          const row = { id, path, version: revisionOf(request.text), refs: [...refs] }
          ;(next.publications ??= []).push(row)
          next.processed = [...(next.processed ?? next.records?.filter(item => !item.pending).map(item => item.entryId) ?? []), ...processed]
          delete next.records
          next.revision = revisionOf(randomUUID())
          const newRevision = await saveBinding(revisionOf(key(directory)), next)
          return { state: 'published', candidateId: id, revision: next.revision, reference: row, ...progress(processed.length, newRevision) }
        } catch (error) { return { state: 'candidate', candidateId: id, path, persisted: true, active: false, error: String(error), recovery: '候选已保存但未生效；使用同一正文、引用及预期版本重验，不能覆盖新版本' } }
      }))
    },
    recording(directory) {
      const records = viewOf(directory).visible()
      return { persisted: records.length, pending: records.filter(row => row.pending).length, derivedFailed: 0 }
    },
    async record(directory, sessionId, operation, commit, signal, input) {
      const origin = recordOrigin(sessionId, operation, input)
      return tracked(queue.run(key(directory), async () => {
        signal.throwIfAborted()
        const value = readBinding(directory)
        const continuity = continuityStatus(value)
        if (!continuity.enabled) throw new Error(continuity.guidance)
        const next = value ?? initialize(directory)
        const result = commit(origin)
        try {
          const actual = (result.entry.origin as ContinuitySource | undefined)?.operation ?? operation
          const reference = memoryView(directory, next).visible().find(row => row.operation === actual)
          if (!reference) throw new Error('账本未包含本次记录')
          await saveBinding(revisionOf(key(directory)), { ...next, revision: revisionOf(randomUUID()) })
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
        const fields = ['moduleId', 'action', 'expectedRevision', ...(selection ? ['sourceId'] : [])]
        if (Object.keys(request).some(field => !fields.includes(field))) throw new Error('记忆请求含未知字段')
        const value = readBinding(directory)
        const revision = value?.revision ?? initialRevision(directory)
        if (request.action === 'status') return { revision, continuity: continuityStatus(value) }
        if (request.action === 'learning-list') {
          const view = memoryView(directory, value)
          return { learning: view.learning(true), active: view.learning(), revision }
        }
        if (request.expectedRevision !== revision) throw new Error('记忆状态版本冲突，请重新查询')
        if (!selection && request.action !== 'enable' && request.action !== 'disable') throw new Error('记忆操作无效')
        const next = structuredClone(value ?? initialize(directory))
        if (selection) {
          const row = next.learning?.find(row => row.id === request.sourceId)
          if (!row) throw new Error('学习不存在')
          if (request.action === 'learning-confirm') {
            if (!continuityStatus(value).enabled) throw new Error('记录已暂停')
            if (row.state !== 'candidate') throw new Error('只有候选可以确认')
            if (memoryView(directory, value).learning(true).find(item => item.id === row.id)?.inactiveReason) throw new Error('学习引用已失效')
            row.state = 'adopted'
            row.confirmation = { sessionId, revision }
          } else {
            row.state = 'withdrawn'
            const disabled = new Set([row.id])
            for (const item of next.learning ?? []) if (item.previous && disabled.has(item.previous)) { item.state = row.state; disabled.add(item.id) }
          }
        } else next.continuity = { enabled: request.action === 'enable', enabledAt: Date.now(), generation: randomUUID() }
        next.revision = revisionOf(randomUUID())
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
