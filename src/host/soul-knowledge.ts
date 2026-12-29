import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { createTargetQueue } from '../shared/target-queue.ts'
import { canonicalDirectory, directoryKey, revisionOf } from './module-write.ts'
import type { KnowledgeDocument, LoadRetrievalSession } from './module-retrieval.ts'
import type { RetrievalEvent } from '../engine/retrieval-reference.ts'
import { isRetrievalUserEvent, publicEventSequences, retrievalEventRevision } from './soul-events.ts'
import { ledgerVersion, readLedgerIndex } from './soul-ledger.ts'
import { pendingPage, recallMemory, type RecallRequest } from './soul-recall.ts'
import { isProtectedDataPath, isRetiredMemoryPath } from './capability-resources.ts'
import { openAssistedBudget } from './soul-assisted-budget.ts'
import { createSoulEvidence, type LoadSoulSession, type SoulAccess } from './soul-evidence.ts'
import { installModulePackage } from './module-package.ts'
import { runModuleDataImport, type ModuleDataImportRequest } from './module-data-import.ts'
import type { AssetFile, AssetImportRequest } from '../shared/asset-transfer.ts'
import type { BridgeValueMap } from '../shared/bridge-contract.ts'
import { definition, conflictDefinition, assessment, learning } from './soul-binding.ts'
import type { Binding, History, ContinuityState, recorded } from './soul-binding.ts'
import { pruneUnusedSources } from './soul-source-pruning.ts'
import { createSoulViews } from './soul-memory-view.ts'
import { availableSources, consolidationPlan, latestHumanInput, learningEvidence, verifyConsolidationEvidence } from './soul-writing.ts'
import { assertRoot, ensureMemoryRoot, identity, memoryRoot, moduleStamp } from './soul-root.ts'

interface MemoryScope { directory: string; sessionId: string; permissions?: SoulAccess; onUnavailable?: () => void }
interface EvidenceScope extends MemoryScope {
  search?: boolean; reference?: boolean; sessionIds?: readonly string[]
  recordRefs?: readonly string[]; candidates?: boolean
}
function continuityStatus(value: ContinuityState) {
  const enabled = value.continuity?.enabled === true
  const guidance = enabled ? '正在记录。'
    : value.continuity ? '记录已暂停，可在「配置能力 → 记忆账本」中恢复。'
      : '请在主会话启用模块。已开启但尚未记录时，停用后重新启用即可。'
  return { enabled, participating: enabled, ...(!enabled && value.continuity ? { nextAction: 'enable' } : {}), guidance }
}
export interface SoulKnowledgeRequest { moduleId: string; action: 'status' | 'sources' | 'source-preview' | 'source-confirm' | 'revoke' | 'enable' | 'disable' | 'learning-list' | 'learning-confirm' | 'learning-forget' | 'learning-withdraw'; expectedRevision?: string; sourceId?: string; sessionId?: string; seqs?: number[] }
export interface SoulKnowledgeOwner {
  bindingState(directory: string): 'bound' | 'unbound' | 'unavailable'
  continuityEnabled(directory: string): boolean
  hasOverview(moduleId: string): boolean
  pendingCount(directory: string): number | undefined
  onOverviewChange(listener: () => void): () => void
  publications(directory: string, sessionId: string): KnowledgeDocument[]
  confirmedLearning(directory: string, sessionId: string): z.infer<typeof learning>[]
  assisted: Awaited<ReturnType<typeof openAssistedBudget>>
  onChange(listener: () => void): () => void
  control(directory: string, sessionId?: string, permissions?: SoulAccess): (sourceIds?: readonly string[]) => void
  status(directory: string, sessionId?: string): { state: 'unbound' | 'bound' | 'unavailable'; binding?: Binding; revision?: string; continuity?: ReturnType<typeof continuityStatus>; consolidationRevision?: string; learningRevision?: string; reason?: string; entry: string }
  settings(directory: string, sessionId: string): { view: BridgeValueMap['soulKnowledge']; bindingRevision: string }
  upgrade(directory: string, files: AssetFile[], request: AssetImportRequest, expectedBindingRevision: string | null, signal: AbortSignal): Promise<{ id: string; backupPath?: string }>
  importData(directory: string, request: ModuleDataImportRequest, signal: AbortSignal): ReturnType<typeof runModuleDataImport>
  sources(directory: string, sessionId: string): { state: string; documents: KnowledgeDocument[]; histories: History[] }
  histories(directory: string, sessionId: string): History[]
  withMemory<T>(scopes: readonly MemoryScope[], signal: AbortSignal | undefined, callback: () => T | Promise<T>): Promise<T>
  withEvidence<T>(scopes: readonly EvidenceScope[], signal: AbortSignal | undefined, callback: (verify: () => Promise<void>) => T | Promise<T>): Promise<T>
  readEvidence: LoadRetrievalSession
  learn(directory: string, sessionId: string, request: { text: string; layer: string; ref: string; refs?: string[]; assessment?: z.infer<typeof assessment>; expectedRevision: string; basis?: string; previous?: string }, signal: AbortSignal, assertAuthorized?: () => void, permissions?: SoulAccess & { learn: 'candidate' | 'allow' | 'deny' }): Promise<Record<string, unknown>>
  learning(directory: string, sessionId: string, includeInactive?: boolean, confirmedOnly?: boolean): z.infer<typeof learning>[]
  manage(directory: string, request: SoulKnowledgeRequest, sessionId: string, signal: AbortSignal, assertAuthorized?: () => void, activate?: () => void): Promise<Record<string, unknown>>
  assertFile(directory: string, absolute: string): void
  observe(directory: string, sessionId: string, eventSeq?: number, parentSessionId?: string, assertAuthorized?: () => void, attached?: boolean, parentAccess?: SoulAccess & { atDispatch: boolean }): Promise<void>
  record(directory: string, sessionId: string, operation: string, commit: (source: ContinuitySource) => { entry: Record<string, unknown> }, signal: AbortSignal, permissions?: SoulAccess): Promise<Record<string, unknown> & { reference?: z.infer<typeof recorded> }>
  evidenceRecord(directory: string, sessionId: string, entryId: string): z.infer<typeof recorded> | undefined
  records(directory: string, sessionId: string): z.infer<typeof recorded>[]
  recall(directory: string, moduleId: string, sessionId: string, request: RecallRequest): ReturnType<typeof recallMemory>
  pendingPage(scope: MemoryScope, options: { limit?: number; cursor?: string }, signal: AbortSignal, verify: () => void): Promise<ReturnType<typeof pendingPage>>
  pendingEntryIds(directory: string, sessionId: string, ids: ReadonlySet<string>): string[]
  recording(directory: string, sessionId: string): { persisted: number; pending: number; derivedFailed: number }
  consolidate(directory: string, sessionId: string, request: { expectedRevision: string; text: string; refs: string[] }, signal: AbortSignal, assertAuthorized?: () => void, permissions?: SoulAccess & { overview?: boolean }): Promise<Record<string, unknown>>
  dispose(): Promise<void>
}
export interface ContinuitySource { sourceId: string; sessionId: string; seq: number; time: number; version: string; operation: string; rootSessionId: string; rootMessageId?: string }

function writeProof(origin: ContinuitySource) {
  return revisionOf(JSON.stringify([origin.operation, origin.sourceId, origin.sessionId, origin.seq, origin.time, origin.version, origin.rootSessionId, origin.rootMessageId]))
}

function automaticSource(value: Binding, sessionId: string, event: RetrievalEvent): History {
  const messageId = (event as { data?: { id?: string } }).data?.id
  return {
    id: revisionOf(JSON.stringify([value.generation, sessionId, messageId ?? event.seq])), sessionId,
    seqs: [event.seq], versions: [retrievalEventRevision(event)], revoked: false, automatic: true,
  }
}

interface Observation {
  generation: string
  cursor: number
  visible: WeakSet<RetrievalEvent>
  input?: { seq: number; version: string }
}

export async function openSoulKnowledge(facility: DomainFacility, loadSession?: LoadSoulSession, warn?: (message: string) => void): Promise<SoulKnowledgeOwner> {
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
  const conflictDomain = await facility.open(conflictDefinition).catch(async error => {
    await Promise.allSettled([domain.close(), assisted.dispose()])
    throw error
  })
  const conflicts = conflictDomain.table('conflicts')
  const controls = new Map<string, { revision: string; token: symbol }>()
  const saveBinding = async (id: string, value: Binding, activate?: () => void) => {
    const changed = table.get(id)?.revision !== value.revision
    await table.put(id, value)
    if (activate) {
      try { activate() }
      catch (error) {
        // 同一模块的队列仍被占用，此时只有本次首次授权，尚未发布。
        try { await table.delete(id) }
        catch (rollback) { throw new AggregateError([error, rollback], '模块启用失败，首次记录授权未能撤回，请核对记录状态') }
        throw error
      }
    }
    boundModuleIds.add(directoryKey(basename(value.directory)))
    reindex(value)
    const revision = consolidationRevision(value)
    if (controls.get(id)?.revision !== revision) controls.set(id, { revision, token: Symbol() })
    if (changed) notifyOverview()
    for (const listener of changeListeners) { try { listener() } catch {} }
    return revision
  }
  const unavailable = new Set<string>()
  const skippedSources = new Set<string>()
  const sourceAvailability = (id: string, available: boolean) => {
    if (available) { skippedSources.delete(id); return }
    if (!warn || skippedSources.has(id)) return
    if (skippedSources.size >= 256) skippedSources.delete(skippedSources.values().next().value!)
    skippedSources.add(id)
    warn('一项授权来源暂不可用或版本已变化，已跳过该项。')
  }
  const conflicted = (source: History) => {
    if (!unavailable.size && !conflicts.size) return false
    const id = revisionOf(JSON.stringify(source))
    return unavailable.has(id) || !!conflicts.get(id)
  }
  const evidence = createSoulEvidence(loadSession, async (rows, references) => {
    const changes = new Map<string, boolean>()
    for (const row of rows) {
      const mismatch = row.seqs.some((seq, index) => references.has(seq) && references.get(seq)!.version !== row.versions[index])
      if (!mismatch && (!conflicts.size && !unavailable.size || row.seqs.some(seq => !references.has(seq)))) continue
      const id = revisionOf(JSON.stringify(row))
      if (mismatch) {
        if (conflicts.get(id)) continue
        unavailable.add(id)
      } else if (!conflicts.get(id) && !unavailable.has(id)) continue
      changes.set(id, mismatch)
    }
    for (const [id, mismatch] of changes) {
      if (mismatch) await conflicts.put(id, true)
      else if (conflicts.get(id)) await conflicts.delete(id)
      unavailable.delete(id)
      notifyOverview()
      for (const listener of changeListeners) { try { listener() } catch {} }
    }
  }, sourceAvailability)
  const observations = new Map<string, Observation>()
  const observationKey = (directory: string, sessionId: string) => JSON.stringify([key(directory), sessionId])
  const loadEvidence = evidence.load
  let active = true
  const pending = new Set<Promise<unknown>>()
  const previews = new Map<string, string>()
  const initialRevision = (directory: string, sessionId: string) => revisionOf(JSON.stringify([moduleStamp(directory), sessionId, 'unbound']))
  const key = (directory: string) => directoryKey(canonicalDirectory(directory))
  const assertActive = () => { if (!active) throw new Error('共享记忆持久状态已释放') }
  const consolidationRevision = (value: Binding) => {
    const recordedSources = new Set(value.records?.map(record => record.sourceId))
    return revisionOf(JSON.stringify({ ...value, revision: undefined, pendingWrite: undefined,
      participants: value.participants?.map(({ cursor: _cursor, grants: _grants, evidenceGrants: _evidenceGrants, ...row }) => row),
      histories: value.histories?.filter(row => !row.automatic || recordedSources.has(row.id) || row.revoked),
    }))
  }
  const status = (directory: string): ReturnType<SoulKnowledgeOwner['status']> => {
    assertActive()
    const current = table.get(revisionOf(key(directory))), entry = '/prompt-tool knowledge <JSON>'
    if (!current) return { state: 'unbound', entry }
    try {
      assertRoot(directory, current)
      const snapshot = structuredClone(current)
      const revision = consolidationRevision(snapshot)
      return { state: 'bound', binding: snapshot, consolidationRevision: revision, learningRevision: revision, entry }
    } catch (error) { return { state: 'unavailable', reason: String((error as Error).message), entry } }
  }
  const readBinding = (directory: string, id = key(directory)) => {
    assertActive()
    const value = table.get(revisionOf(id))
    if (!value) throw new Error(continuityStatus({}).guidance)
    assertRoot(directory, value)
    return value
  }
  const enableContinuity = (next: ContinuityState) => {
    if (!next.continuity?.enabled) next.continuity = { enabled: true, enabledAt: Date.now(), generation: randomUUID() }
  }
  const joinContinuity = async (next: ContinuityState, sessionId: string, signal: AbortSignal) => {
    const control = next.continuity
    if (!control?.enabled) return
    const participants = next.participants ??= []
    if (participants.some(row => row.sessionId === sessionId && row.generation === control.generation)) return
    const session = await evidence.loadRaw(sessionId, signal)
    if (!session || session.id !== sessionId) throw new Error('无法核实启用会话界线')
    const boundary = session.snapshotEvents().reduce((max, event) => Math.max(max, event.seq), -1)
    const grants = next.histories?.filter(row => !row.revoked && row.sessionId === sessionId).map(row => row.id) ?? []
    participants.push({ sessionId, boundary, cursor: boundary, generation: control.generation, rootSessionId: sessionId, grants })
  }
  const { memoryView, recordView, accessFor, indexOf, reindex } = createSoulViews({ evidence, key, readBinding, conflicted })
  const sources = (directory: string, sessionId: string) => memoryView(directory, sessionId).sources()
  const tracked = <T>(operation: Promise<T>): Promise<T> => {
    pending.add(operation)
    void operation.then(() => pending.delete(operation), () => pending.delete(operation))
    return operation
  }
  const visibleRecords = (directory: string, sessionId: string) => structuredClone(memoryView(directory, sessionId).visible())
  const reconcile = (directory: string, value: Binding, origins = readLedgerIndex(directory).origins) => {
    const operations = new Set(value.records?.map(row => row.operation))
    const pending = value.pendingWrite
    for (const [entryId, origin] of origins) {
      if (!origin || operations.has(origin.operation)) continue
      let source = indexOf(value).byId.get(origin.sourceId)
      if (!source && pending && pending.proof === writeProof(origin)) {
        // 只有已核验写入的凭据才能补回首次登记，账本原文不能自行授予访问权。
        const participant = value.participants?.find(row => row.sessionId === origin.sessionId && row.generation === pending.generation)
        if (!participant || participant.rootSessionId !== origin.rootSessionId) throw new Error('写账来源的参与身份已变化')
        source = { id: origin.sourceId, sessionId: origin.sessionId, seqs: [origin.seq], versions: [origin.version], revoked: false, automatic: true }
        if (conflicted(source)) throw new Error('写账原文版本存在冲突')
        ;(value.histories ??= []).push(source)
        participant.grants.push(source.id)
        participant.evidenceGrants?.push(source.id)
        reindex(value)
      }
      if (!source || source.sessionId !== origin.sessionId || source.versions[source.seqs.indexOf(origin.seq)] !== origin.version) continue
      operations.add(origin.operation)
      ;(value.records ??= []).push({ ...origin, entryId, pending: true })
    }
    delete value.pendingWrite
  }
  const bindingHandoff = (directory: string, signal: AbortSignal) => {
    signal.throwIfAborted(); assertActive()
    const current = status(directory)
    if (current.state === 'unavailable') throw new Error('记忆授权不可用：' + current.reason)
    const previous = current.binding
    return {
      signal, bindingRevision: previous?.revision,
      beforeCommit() {
        signal.throwIfAborted(); assertActive()
        const latest = status(directory)
        if (latest.state !== current.state || latest.binding?.revision !== previous?.revision) throw new Error('记忆授权或身份已变化，请重新预览')
      },
      async commit() {
        if (!previous) return
        signal.throwIfAborted(); assertActive()
        const next = { ...previous, moduleIdentity: identity(directory), identity: identity(memoryRoot(directory)), assistedIdentity: previous.assistedIdentity ?? previous.moduleIdentity, revision: revisionOf(randomUUID()) }
        assertRoot(directory, next)
        await saveBinding(revisionOf(key(directory)), next)
      },
    }
  }
  const writingScope = (directory: string, sessionId: string, refs: readonly string[], learningId?: string) => {
    const value = readBinding(directory), { byId } = indexOf(value)
    const participant = value.participants?.findLast(row => row.sessionId === sessionId)
    const ids = new Set([sessionId, participant?.rootSessionId ?? sessionId])
    const addSource = (id: string) => {
      const source = byId.get(id)
      if (source) ids.add(source.sessionId)
    }
    for (const ref of refs) {
      const record = value.records?.find(row => row.entryId === ref)
      const publication = value.publications?.find(row => row.id === ref)
      if (publication) publication.roots.forEach(addSource)
      else addSource(record?.sourceId ?? ref)
    }
    const visited = new Set<string>()
    while (learningId && !visited.has(learningId)) {
      visited.add(learningId)
      const row = value.learning?.find(item => item.id === learningId)
      if (!row) break
      addSource(row.sourceId)
      for (const item of row.evidence ?? []) addSource(item.id)
      learningId = row.previous
    }
    return { directory, sessionId, sessionIds: [...ids] }
  }
  const owner: SoulKnowledgeOwner = {
    bindingState(directory) {
      assertActive()
      const value = table.get(revisionOf(key(directory)))
      if (!value) return 'unbound'
      try { assertRoot(directory, value); return 'bound' } catch { return 'unavailable' }
    },
    continuityEnabled(directory) {
      assertActive()
      const value = table.get(revisionOf(key(directory)))
      if (!value?.continuity?.enabled) return false
      try { assertRoot(directory, value); return true } catch { return false }
    },
    hasOverview(moduleId) { return active && boundModuleIds.has(directoryKey(moduleId)) },
    pendingCount(directory) {
      assertActive()
      const value = table.get(revisionOf(key(directory)))
      if (!value) return
      assertRoot(directory, value)
      if (!value.records?.length) return 0
      const version = value.revision + ledgerVersion(directory)
      const cached = overviewCounts.get(directory)
      if (cached?.version === version) return cached.pending
      const pending = recordView(directory, value, row => !row.revoked).visible().filter(row => row.pending).length
      if (overviewCounts.size >= 8) overviewCounts.delete(overviewCounts.keys().next().value!)
      overviewCounts.set(directory, { version, pending })
      return pending
    },
    onOverviewChange(listener) { overviewListeners.add(listener); return () => { overviewListeners.delete(listener) } },
    publications(directory, sessionId) { return memoryView(directory, sessionId).documents() },
    readEvidence: evidence.load,
    assisted,
    onChange(listener) { changeListeners.add(listener); return () => { changeListeners.delete(listener) } },
    status(directory, sessionId) {
      const snapshot = status(directory)
      if (sessionId && snapshot.state !== 'unavailable') {
        snapshot.continuity = continuityStatus(snapshot.binding ?? {})
        snapshot.revision = snapshot.binding?.revision ?? initialRevision(directory, sessionId)
      }
      return snapshot
    },
    settings(directory, sessionId) {
      assertActive()
      const stamp = moduleStamp(directory)
      const value = table.get(revisionOf(key(directory)))
      if (value) assertRoot(directory, value, stamp)
      const bindingRevision = value?.revision ?? initialRevision(directory, sessionId)
      const revision = revisionOf(JSON.stringify([stamp, sessionId, bindingRevision]))
      return { bindingRevision, view: { revision, initialized: !!value, enabled: value?.continuity?.enabled === true } }
    },
    control(directory, sessionId, permissions) {
      const access = status(directory)
      if (access.state !== 'bound') throw new Error('记忆授权不可用')
      const id = revisionOf(key(directory)), revision = access.consolidationRevision!
      if (controls.get(id)?.revision !== revision) controls.set(id, { revision, token: Symbol() })
      const token = controls.get(id)!.token
      const value = table.get(id)!
      const scope = sessionId && accessFor(value, sessionId, permissions)
      return sourceIds => {
        assertActive()
        if (controls.get(id)?.token !== token) throw new Error('输入、来源、授权或整理版本已变化')
        assertRoot(directory, value)
        if (!sourceIds?.length) return
        for (const sourceId of sourceIds) {
          const source = indexOf(value).byId.get(sourceId)
          if (!source || !scope || !scope.authorized(source) || conflicted(source)) throw new Error('所选证据已失效或未获授权')
        }
      }
    },
    sources,
    histories(directory, sessionId) { return structuredClone(memoryView(directory, sessionId).histories()) },
    importData(directory, request, signal) {
      return tracked(queue.run(key(directory), () => runModuleDataImport(directory, request, bindingHandoff(directory, signal))))
    },
    upgrade(directory, files, request, expectedBindingRevision, signal) {
      return tracked(queue.run(key(directory), () => {
        const handoff = bindingHandoff(directory, signal)
        if ((handoff.bindingRevision ?? null) !== expectedBindingRevision) throw new Error('升级记忆状态已变化，请重新预览')
        return installModulePackage(dirname(directory), files, request, { preserveAssets: true, ...handoff })
      }))
    },
    confirmedLearning(directory, sessionId) { return owner.learning(directory, sessionId, false, true) },
    learning(directory, sessionId, includeInactive, confirmedOnly) {
      return memoryView(directory, sessionId).learning(includeInactive, confirmedOnly)
    },
    recall(directory, moduleId, sessionId, request) {
      return recallMemory(memoryView(directory, sessionId), moduleId, request)
    },
    async learn(directory, sessionId, request, signal, assertAuthorized, permissions) {
      signal.throwIfAborted(); assertAuthorized?.()
      const parsed = z.object({ text: z.string().min(1).max(2048), layer: learning.shape.layer, ref: z.string(), refs: z.array(z.string()).max(200).optional(), assessment: assessment.optional(), expectedRevision: z.string(), basis: z.enum(['explicit-long-term', 'inference']).default('inference'), previous: z.string().optional() }).strict().parse(request)
      const scope = writingScope(directory, sessionId, [parsed.ref, ...(parsed.refs ?? []), ...(parsed.assessment?.counterRefs ?? [])], parsed.previous)
      return owner.withEvidence([{ ...scope, permissions }], signal, () => tracked(queue.run(key(directory), async () => {
        signal.throwIfAborted()
        const value = readBinding(directory)
        if (!value.continuity?.enabled || consolidationRevision(value) !== parsed.expectedRevision) throw new Error('学习版本冲突或记录已暂停')
        const initial = memoryView(directory, sessionId)
        const records = new Map(initial.currentRecords().map(row => [row.entryId, row]))
        const record = records.get(parsed.ref)
        const source = initial.sources().histories.find(row => row.id === record?.sourceId)
        if (!source) throw new Error('学习必须引用有效正式记录')
        const session = await loadEvidence(source.sessionId)
        const event = session?.snapshotEvents().find(event => event.seq === record!.seq)
        if (!event || revisionOf(JSON.stringify(event)) !== record!.version) throw new Error('学习原始来源版本已变化')
        const data = (event as unknown as { data: { source?: { kind?: string }; content?: Array<{ type: string; text?: string }> } }).data
        const participant = value.participants?.findLast(row => row.sessionId === source.sessionId)
        const original = data.content?.filter(row => row.type === 'text').map(row => row.text ?? '').join('\n')
        const scopeText = original?.replace(/(?:不|并非|绝非|不是)(?:只|仅仅|仅)?(?:是|限于|限)?(?:这次|本次|暂时|今天|当前任务)|not (?:just |only )(?:this time|temporar\w*)/gi, '')
        const direct = parsed.basis === 'explicit-long-term' && !participant?.parent && event.type === 'user/message' && data.source?.kind === 'user' && typeof scopeText === 'string' && /以后|今后|长期|始终|总是|from now on|always|going forward/i.test(scopeText) && !/这次|本次|暂时|今天|当前任务|just this|this time|temporar/i.test(scopeText) && !/身份|核心|原则|锁定|identity|principle|locked/i.test(original!) && !['core', 'locked'].includes(parsed.layer)
        const view = memoryView(directory, sessionId)
        if (parsed.previous && !view.learning().some(row => row.id === parsed.previous && row.layer === parsed.layer)) throw new Error('被替换学习不存在或不适用')
        const refs = [...new Set([parsed.ref, ...(parsed.refs ?? [])])]
        const { dependencies, roots, supporting, derivedRefs } = await learningEvidence(evidence, view, records, refs, parsed.assessment?.counterRefs ?? [])
        const currentParticipant = value.participants?.findLast(row => row.sessionId === sessionId && row.generation === value.continuity?.generation)
        const rootSession = await loadEvidence(currentParticipant?.rootSessionId ?? sessionId)
        const finalView = memoryView(directory, sessionId)
        const finalAccess = finalView.sources()
        const finalHistoryAt = evidence.histories(finalAccess.histories)
        if (!refs.every(finalView.validRef) || (parsed.assessment && !parsed.assessment.counterRefs.every(finalView.validRef))) throw new Error('学习引用已失效')
        for (const [id, version] of dependencies) {
          const origin = finalHistoryAt(id)
          if (!origin || origin.version !== version || !origin.valid) throw new Error('学习提交证据已变化或撤权')
        }
        for (const ref of derivedRefs) {
          if (!finalAccess.documents.some(item => item.sourceId === ref)) throw new Error('学习提交派生来源已失效')
        }
        if (parsed.previous && !finalView.learning().some(row => row.id === parsed.previous)) throw new Error('被替换学习已失效')
        if (!currentParticipant || latestHumanInput(rootSession) !== currentParticipant.rootMessageId) throw new Error('新输入已使学习候选失效')
        signal.throwIfAborted(); assertAuthorized?.(); assertActive()
        if (readBinding(directory).revision !== value.revision) throw new Error('学习提交版本冲突')
        const inferred = parsed.basis === 'inference' && supporting.size >= 2 && parsed.assessment?.decision === 'adopt' && !parsed.assessment.unresolved && !['core', 'locked'].includes(parsed.layer)
        const row = learning.parse({ id: revisionOf(JSON.stringify([refs, parsed.text, parsed.layer, parsed.previous, parsed.assessment])), text: parsed.text, layer: parsed.layer, sourceId: source.id, sourceVersion: revisionOf(JSON.stringify(source)), evidence: [...dependencies].map(([id, version]) => ({ id, version })), roots: [...roots], refs, ...(parsed.assessment ? { assessment: parsed.assessment } : {}), state: permissions?.learn !== 'candidate' && (direct || inferred) ? 'adopted' : 'candidate', ...(parsed.previous ? { previous: parsed.previous } : {}) })
        if (value.learning?.some(item => item.id === row.id)) return value.learning.find(item => item.id === row.id)!
        await saveBinding(revisionOf(key(directory)), { ...value, learning: [...(value.learning ?? []), row], revision: revisionOf(randomUUID()) })
        return row
      })))
    },
    async withMemory(scopes, signal, callback) {
      return owner.withEvidence(scopes.map(scope => ({ ...scope, sessionIds: [] })), signal, () => callback())
    },
    async withEvidence(scopes, signal, callback) {
      assertActive(); signal?.throwIfAborted()
      const selections = []
      for (const { directory, sessionId, sessionIds: requested, permissions, search, reference, recordRefs, candidates, onUnavailable } of scopes) {
        if (!sessionId) throw new Error('证据操作缺少真实会话')
        let value: Binding, access: ReturnType<typeof accessFor>
        try {
          value = readBinding(directory)
          access = accessFor(value, sessionId, permissions)
        } catch (error) {
          signal?.throwIfAborted()
          assertActive()
          if (!onUnavailable) throw error
          onUnavailable()
          continue
        }
        const sessionIds = requested && new Set(requested)
        const live = [sessionId, access.participant?.rootSessionId ?? sessionId].filter(id => !sessionIds || sessionIds.has(id))
        const refs = recordRefs && new Set(recordRefs)
        const records = refs && value.records?.filter(row => refs.has(row.entryId))
        const recordSources = records?.length && records.length === refs?.size ? new Set(records.map(row => row.sourceId)) : undefined
        const roots = search && new Set(value.publications?.flatMap(row => row.roots))
        const histories = access.histories(sessionIds).filter(row =>
          (!recordSources || recordSources.has(row.id)) && (!roots || !row.automatic || access.local(row) || roots.has(row.id)))
        const temporary: History[] = []
        const participant = access.participant
        if (participant && access.localEvidence && live.includes(sessionId) && (!requested || reference) && !recordRefs) {
          const observed = observations.get(observationKey(directory, sessionId))
          if (observed?.generation === participant.generation) {
            const session = await evidence.loadRaw(sessionId, signal)
            if (session?.id !== sessionId) throw new Error('当前会话暂不可用')
            for (const event of session.snapshotEvents()) {
              if (!observed.visible.has(event)) continue
              const row = automaticSource(value, sessionId, event)
              if (!indexOf(value).byId.has(row.id)) temporary.push(row)
            }
          }
        }
        selections.push({ key: JSON.stringify([key(directory), sessionId]), sessionId, sessionIds, permissions, search, reference,
          histories, live, recordSources, candidates, temporary })
      }
      return evidence.run(selections, signal, () => { signal?.throwIfAborted(); return callback(evidence.verify) })
    },
    evidenceRecord(directory, sessionId, entryId) {
      return memoryView(directory, sessionId).evidenceRecords.visible().find(row => row.entryId === entryId)
    },
    records: visibleRecords,
    pendingPage(scope, { limit, cursor }, signal, verify) {
      const { directory, sessionId } = scope
      return owner.withMemory([scope], signal, () => tracked(queue.run(key(directory), () => {
        signal.throwIfAborted()
        verify()
        const view = memoryView(directory, sessionId)
        const ids = view.visible().filter(row => row.pending).map(row => row.entryId)
        return pendingPage(view.ledger, sessionId, ids, consolidationRevision(view.value), limit, cursor)
      })))
    },
    pendingEntryIds(directory, sessionId, ids) {
      const { value, participant, visible } = memoryView(directory, sessionId)
      if (!value.continuity?.enabled || participant?.generation !== value.continuity.generation || !participant.rootMessageId) return []
      return visible().filter(row => row.pending && row.sessionId === sessionId
        && row.rootMessageId === participant.rootMessageId && ids.has(row.entryId)).map(row => row.entryId)
    },
    async consolidate(directory, sessionId, request, signal, assertAuthorized, permissions) {
      signal.throwIfAborted(); assertAuthorized?.()
      if (typeof request.text !== 'string' || !request.text.trim() || Buffer.byteLength(request.text) > 1024 * 1024 || !Array.isArray(request.refs) || !request.refs.length || request.refs.length > 200 || request.refs.some(ref => typeof ref !== 'string' || ref.length > 256) || typeof request.expectedRevision !== 'string') throw new Error('整理正文或引用非法、缺失或超限')
      const selection = await queue.run(key(directory), () => writingScope(directory, sessionId, request.refs))
      return owner.withEvidence([{ ...selection, permissions, recordRefs: request.refs }], signal, async () => {
        signal.throwIfAborted(); assertAuthorized?.()
        const value = readBinding(directory), view = memoryView(directory, sessionId), access = view.sources()
        const id = revisionOf(JSON.stringify([sessionId, request.expectedRevision, request.text, request.refs]))
        const prior = value.publications?.find(row => row.id === id)
        const revision = consolidationRevision(value)
        if (!prior && (!value.continuity?.enabled || revision !== request.expectedRevision)) throw new Error('整理版本冲突或记录已暂停')
        const records = view.currentRecords()
        const progress = (processed: number, version = revision) => permissions?.overview && permissions.memory !== 'none'
          ? { processed, remaining: records.filter(row => row.pending).length - processed, consolidationRevision: version }
          : { processed }
        if (prior) return { state: access.documents.some(row => row.sourceId === id) ? 'published' : 'inactive', candidateId: id, ...progress(0) }
        const { roots, processed } = consolidationPlan(value, access, records, request.refs)
        if (!processed.size) return { state: 'no-work', ...progress(0) }
        const verify = async () => {
          signal.throwIfAborted(); assertAuthorized?.(); assertActive()
          const current = readBinding(directory)
          if (consolidationRevision(current) !== request.expectedRevision) throw new Error('整理版本、输入或授权已变化')
          const currentAccess = sources(directory, sessionId)
          const allowed = availableSources(currentAccess)
          if (![...roots].every(root => allowed.has(root))) throw new Error('整理证据已失效')
          const historyRoots = currentAccess.histories.filter(row => roots.has(row.id))
          const participant = current.participants?.findLast(row => row.sessionId === sessionId && row.generation === current.continuity?.generation)
          const session = await verifyConsolidationEvidence(evidence, historyRoots, sessionId, participant?.rootSessionId ?? sessionId)
          const finalView = memoryView(directory, sessionId)
          const finalAllowed = availableSources(finalView.sources())
          if (![...roots].every(root => finalAllowed.has(root))) throw new Error('整理来源版本或授权已变化')
          if (!participant || latestHumanInput(session) !== participant.rootMessageId) throw new Error('新输入已使整理候选失效')
          if (!request.refs.every(finalView.validRef)) throw new Error('整理引用已变化')
          signal.throwIfAborted(); assertAuthorized?.(); assertActive()
          if (readBinding(directory).revision !== current.revision) throw new Error('整理提交版本冲突')
        }
        await verify()
        const path = 'soul-publication-' + id + '.md', root = memoryRoot(directory)
        const absolute = join(root, path), target = identity(root)
        try { writeFileSync(absolute, request.text, { flag: 'wx', encoding: 'utf8' }) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          const stat = lstatSync(absolute)
          if (!stat.isFile() || stat.isSymbolicLink() || readFileSync(absolute, 'utf8') !== request.text) throw new Error('候选版本已被替换，不能覆盖')
        }
        try {
          return await tracked(queue.run(key(directory), async () => {
            await verify()
            if (identity(root) !== target) throw new Error('记忆目录已变化')
            if (lstatSync(absolute).isSymbolicLink() || readFileSync(absolute, 'utf8') !== request.text) throw new Error('候选正文版本已变化')
            const next = structuredClone(readBinding(directory))
            const sources = indexOf(next).byId
            const row = { id, path, version: revisionOf(request.text), roots: [...roots], rootVersions: [...roots].map(id => revisionOf(JSON.stringify(sources.get(id)))), refs: [...request.refs] }
            ;(next.publications ??= []).push(row)
            for (const record of next.records ?? []) if (processed.has(record.entryId)) record.pending = false
            next.revision = revisionOf(randomUUID())
            signal.throwIfAborted(); assertActive(); assertAuthorized?.()
            const newRevision = await saveBinding(revisionOf(key(directory)), next)
            return { state: 'published', candidateId: id, revision: next.revision, reference: row, ...progress(processed.size, newRevision) }
          }))
        } catch (error) { return { state: 'candidate', candidateId: id, path, persisted: true, active: false, error: String(error), recovery: '候选已保存但未生效；使用同一正文、引用及预期版本重验，不能覆盖新版本' } }
      })
    },
    recording(directory, sessionId) {
      const view = memoryView(directory, sessionId), records = view.visible()
      const ids = new Set(records.map(row => row.entryId))
      const pending = view.value.pendingWrite
      const ownWrite = pending && pending.generation === view.participant?.generation
        && evidence.assert(JSON.stringify([key(directory), sessionId])).permissions?.memory !== 'none'
      let persisted = 0, derivedFailed = 0
      for (const [id, origin] of view.ledger().origins) {
        if (!origin || !view.sourceAt(origin.sourceId) && !(ownWrite && origin.sessionId === sessionId && pending.proof === writeProof(origin))) continue
        persisted++
        if (!ids.has(id)) derivedFailed++
      }
      return { persisted, pending: records.filter(row => row.pending).length, derivedFailed }
    },
    observe(directory, sessionId, eventSeq, parentSessionId, assertAuthorized, attached, parentAccess) {
      const run = () => tracked(queue.run(key(directory), async () => {
        const value = readBinding(directory), control = value.continuity
        if (!control?.enabled) return
        const session = await evidence.loadRaw(sessionId)
        if (!session) throw new Error('真实会话不可读取')
        const events = session.snapshotEvents()
        const priorParticipant = value.participants?.find(row => row.sessionId === sessionId && row.generation === control.generation)
        const location = observationKey(directory, sessionId)
        const previous = observations.get(location)
        const observed: Observation = !attached && previous?.generation === control.generation ? previous
          : { generation: control.generation, cursor: -1, visible: new WeakSet() }
        const cursor = Math.max(priorParticipant?.cursor ?? -1, observed.cursor)
        if (priorParticipant && !attached && !value.pendingWrite && (events.at(-1)?.seq ?? -1) <= cursor) return
        const next = value.pendingWrite ? structuredClone(value) : {
          ...value, participants: value.participants?.map(row => row === priorParticipant ? { ...row } : row),
        }
        let participant = next.participants?.find(row => row.sessionId === sessionId && row.generation === control.generation)
        if (participant && attached && eventSeq !== undefined) participant.cursor = Math.max(participant.cursor, eventSeq - 1)
        if (!participant) {
          const parent = parentSessionId && next.participants?.find(row => row.sessionId === parentSessionId && row.generation === control.generation)
          if (parentSessionId && !parent) return
          const boundary = eventSeq === undefined ? events.reduce((max, row) => Math.max(max, row.seq), -1) : eventSeq - 1
          participant = { sessionId, generation: control.generation, boundary, cursor: boundary, grants: [], rootSessionId: sessionId }
          const priorTask = next.participants?.findLast(row => row.sessionId === sessionId && row.parent)
          if (parent) {
            const inherit = parentAccess?.atDispatch || priorTask !== undefined
            const access = accessFor(value, parent.sessionId, inherit ? parentAccess : { memory: 'none', evidence: 'none' })
            const count = inherit ? value.records?.length ?? 0 : 0
            participant.parent = parent.sessionId
            participant.rootSessionId = parent.rootSessionId
            participant.rootMessageId = parent.rootMessageId
            participant.recordBoundary = access.boundary ?? count
            participant.evidenceBoundary = access.evidenceBoundary ?? count
            participant.evidenceGrants = []
            const recorded = indexOf(value).recorded
            for (const item of value.histories ?? []) {
              if (item.automatic && !recorded.has(item.id) || conflicted(item)) continue
              if (access.authorized(item)) participant.grants.push(item.id)
              if (access.evidenceRoot(item)) participant.evidenceGrants.push(item.id)
            }
          }
          if (priorTask) {
            if (priorTask.parent !== parentSessionId) return
            const priorGrants = new Set(priorTask.grants)
            const priorEvidence = new Set(priorTask.evidenceGrants)
            participant.recordBoundary = Math.min(participant.recordBoundary!, priorTask.recordBoundary ?? 0)
            participant.evidenceBoundary = Math.min(participant.evidenceBoundary!, priorTask.evidenceBoundary ?? 0)
            participant.grants = participant.grants.filter(id => priorGrants.has(id))
            participant.evidenceGrants = participant.evidenceGrants!.filter(id => priorEvidence.has(id))
            participant.rootSessionId = priorTask.rootSessionId
            participant.rootMessageId = priorTask.rootMessageId
          }
          ;(next.participants ??= []).push(participant)
        }
        if (participant.parent) {
          const parent = next.participants?.find(row => row.sessionId === participant!.parent && row.generation === control.generation)
          if (!parent) return
        }
        participant.cursor = Math.max(participant.cursor, cursor)
        let offset = events.length
        while (offset > 0 && events[offset - 1]!.seq > participant.cursor) offset--
        const delta = events.slice(offset)
        const visible = publicEventSequences(events, offset)
        for (const event of delta) {
          participant.cursor = event.seq
          const data = (event as unknown as { data: { id?: string; source?: { kind?: string } } }).data
          if (!data || event.time === undefined || event.time < control.enabledAt) continue
          if (!participant.parent && event.type === 'user/message' && data.source?.kind === 'user' && typeof data.id === 'string') participant.rootMessageId = data.id
        }
        if (value.pendingWrite) reconcile(directory, next)
        assertActive(); assertAuthorized?.()
        if (!priorParticipant || attached || value.pendingWrite || participant.rootMessageId !== priorParticipant.rootMessageId
          || delta.some(event => event.type === 'command/run' || event.type === 'command/done')) {
          if (readBinding(directory).revision !== value.revision) throw new Error('记忆来源版本已变化')
          if (next.records?.length !== value.records?.length) next.revision = revisionOf(randomUUID())
          await saveBinding(revisionOf(key(directory)), next)
        }
        for (const event of delta) {
          if (!visible.has(event.seq) || event.time === undefined || event.time < control.enabledAt) continue
          observed.visible.add(event)
          if (event.type === 'user/message' && (participant.parent || isRetrievalUserEvent(event))) {
            observed.input = { seq: event.seq, version: retrievalEventRevision(event) }
          }
        }
        observed.cursor = participant.cursor
        observations.set(location, observed)
      }))
      return parentSessionId ? owner.withMemory([{ directory, sessionId: parentSessionId, permissions: parentAccess }], undefined, run) : run()
    },
    record(directory, sessionId, operation, commit, signal, permissions) {
      const access = permissions && { ...permissions, evidence: 'global' as const }
      return owner.withEvidence([{ directory, sessionId, sessionIds: [sessionId], permissions: access }], signal, () => tracked(queue.run(key(directory), async () => {
        signal.throwIfAborted()
        const value = readBinding(directory), participant = value.participants?.find(row => row.sessionId === sessionId && row.generation === value.continuity?.generation)
        if (!value.continuity?.enabled || !participant) throw new Error(continuityStatus(value).guidance)
        const allowed = memoryView(directory, sessionId).histories()
        const session = await loadEvidence(sessionId)
        const events = session?.snapshotEvents() ?? []
        const eventsBySeq = new Map(events.map(event => [event.seq, event]))
        const observed = observations.get(observationKey(directory, sessionId))
        const input = observed?.generation === participant.generation ? observed.input : undefined
        const current = input && eventsBySeq.get(input.seq)
        if (input && (!current || current.type !== 'user/message' || revisionOf(JSON.stringify(current)) !== input.version)) {
          throw new Error('原始事件版本已变化')
        }
        const proposed = current && automaticSource(value, sessionId, current)
        const existing = allowed.findLast(row => {
          if (row.sessionId !== sessionId || !participant.grants.includes(row.id)) return false
          if (proposed && proposed.id !== row.id) return false
          const event = eventsBySeq.get(row.seqs[0]!)
          if (!event) return false
          const data = (event as unknown as { data?: { id?: string; source?: { kind?: string } } }).data
          return event.type === 'user/message' && (participant.parent || data?.source?.kind === 'user' && data.id === participant.rootMessageId)
        })
        const source = existing ?? (proposed && !indexOf(value).byId.has(proposed.id) && !conflicted(proposed) ? proposed : undefined)
        if (!source || !participant.parent && (!participant.rootMessageId || latestHumanInput(session) !== participant.rootMessageId)) throw new Error('缺少当前已授权真实来源')
        const event = eventsBySeq.get(source.seqs[0]!)
        if (!event || event.time === undefined || revisionOf(JSON.stringify(event)) !== source.versions[0]) throw new Error('原始事件版本已变化')
        signal.throwIfAborted(); assertActive()
        if (readBinding(directory).revision !== value.revision) throw new Error('记忆来源版本已变化')
        const origin = { operation, sourceId: source.id, sessionId, seq: event.seq, time: event.time, version: source.versions[0]!, rootSessionId: participant.rootSessionId, ...(participant.rootMessageId ? { rootMessageId: participant.rootMessageId } : {}) }
        const id = revisionOf(key(directory))
        // 首笔写入跨越账本和存储域。先留下操作凭据，落账后才建立可读来源。
        if (!existing) {
          if (value.pendingWrite) throw new Error('上一笔写账尚待核验，请先恢复登记')
          await table.put(id, { ...value, pendingWrite: { generation: participant.generation, proof: writeProof(origin) } })
        }
        let result
        try {
          if (!existing) {
            const latest = await loadEvidence(sessionId, signal)
            const original = latest?.snapshotEvents().find(row => row.seq === event.seq)
            if (!original || revisionOf(JSON.stringify(original)) !== origin.version
              || !participant.parent && latestHumanInput(latest) !== participant.rootMessageId) throw new Error('原始事件版本已变化')
            signal.throwIfAborted(); assertActive()
            if (readBinding(directory).revision !== value.revision) throw new Error('记忆来源版本已变化')
          }
          result = commit(origin)
        } catch (error) {
          if (!existing && !Array.from(readLedgerIndex(directory).origins.values()).some(row => row?.operation === operation)) await table.put(id, value)
          throw error
        }
        try {
          const next = structuredClone(readBinding(directory))
          reconcile(directory, next)
          next.revision = revisionOf(randomUUID())
          signal.throwIfAborted(); assertActive()
          await saveBinding(revisionOf(key(directory)), next)
          const actualOperation = (result.entry.origin as ContinuitySource | undefined)?.operation ?? operation
          const record = next.records?.find(row => row.operation === actualOperation)
          if (!record) throw new Error('原始条目未能关联有效来源')
          return { ...result, persisted: true, reference: record, derived: { state: 'pending' } }
        } catch (error) { return { ...result, persisted: true, derived: { state: 'failed', error: String(error), recovery: '原始记录已保存；恢复会补登记，不要重放事实' } } }
      })))
    },
    assertFile(directory, absolute) {
      assertActive()
      const local = relative(directory, absolute).split('\\').join('/').toLowerCase()
      if (isRetiredMemoryPath(local)) throw new Error('此路径不属于当前记忆格式')
      if (local === 'data/.soul/memory' || local.startsWith('data/.soul/memory/')) throw new Error('共享记忆摘要只能通过授权检索读取')
      if (table.get(revisionOf(key(directory))) && (isProtectedDataPath(local) || local === 'data/.soul/overview.md')) throw new Error('账本和 SELF 诊断快照不能经普通文件入口使用')
    },
    async manage(directory, request, sessionId, signal, assertAuthorized, activate) {
      const run = async () => tracked(queue.run(key(directory), async () => {
        signal.throwIfAborted()
        if (!sessionId || request.moduleId !== basename(directory)) throw new Error('记忆来源操作缺少真实会话或模块主语')
        const source = request.action === 'source-preview' || request.action === 'source-confirm'
        const fields = source ? ['sessionId', 'seqs']
          : ['revoke', 'learning-confirm', 'learning-forget', 'learning-withdraw'].includes(request.action) ? ['sourceId'] : []
        if (Object.keys(request).some(field => !['moduleId', 'action', 'expectedRevision', ...fields].includes(field))) throw new Error('记忆请求含未知字段')
        if (activate) {
          if (request.action !== 'enable' || table.get(revisionOf(key(directory)))) throw new Error('模块记录状态已变化，请刷新')
          if (!assertAuthorized) throw new Error('首次记录需要真实主会话')
          const verify = () => {
            signal.throwIfAborted(); assertActive(); assertAuthorized()
            if (initialRevision(directory, sessionId) !== request.expectedRevision) throw new Error('模块或授权已变化，请刷新')
          }
          verify()
          const next: ContinuityState = {}
          enableContinuity(next)
          await joinContinuity(next, sessionId, signal)
          verify()
          const root = ensureMemoryRoot(directory), revision = revisionOf(randomUUID())
          await saveBinding(revisionOf(key(directory)), { ...next, directory: canonicalDirectory(directory), moduleIdentity: identity(directory),
            identity: identity(root), generation: randomUUID(), revision }, () => { verify(); activate() })
          return { state: 'persisted', revision }
        }
        const value = readBinding(directory)
        if (!value.continuity?.enabled && (source || request.action === 'learning-confirm')) throw new Error(continuityStatus(value).guidance)
        if (request.action === 'learning-list') {
          const view = memoryView(directory, sessionId)
          return { learning: view.learning(true), active: view.learning(), revision: value.revision }
        }
        if (request.action === 'sources') return { ...sources(directory, sessionId), registrations: value.histories ?? [], revision: value.revision }
        if (request.expectedRevision !== value.revision && request.action !== 'source-preview') throw new Error('记忆状态版本冲突，请重新查询')
        const next = structuredClone(value)
        if (['learning-confirm', 'learning-forget', 'learning-withdraw'].includes(request.action)) {
          if (value.participants?.findLast(row => row.sessionId === sessionId)?.parent) throw new Error('子任务不能确认或管理用户学习')
          const row = next.learning?.find(row => row.id === request.sourceId)
          const manageable = request.action === 'learning-confirm' ? sources(directory, sessionId).histories : value.histories ?? []
          if (!row || !manageable.some(source => source.id === row.sourceId)) throw new Error('学习不存在或当前无权管理')
          if (request.action === 'learning-confirm') {
            if (row.state !== 'candidate') throw new Error('只有候选可以确认')
            if (owner.learning(directory, sessionId, true).find(item => item.id === row.id)?.inactiveReason) throw new Error('学习依赖证据已失效')
            const available = new Set(manageable.map(item => item.id))
            if (row.evidence?.some(item => !available.has(item.id))) throw new Error('学习依赖原始证据不可用')
            const source = value.histories!.find(source => source.id === row.sourceId)!
            await loadEvidence(source.sessionId)
            const selected = evidence.histories([source])(source.id)!
            if (selected.version !== row.sourceVersion || !selected.valid) throw new Error('学习证据已变化')
            row.state = 'adopted'
            row.confirmation = { sessionId, revision: value.revision }
          } else {
            row.state = request.action === 'learning-forget' ? 'forgotten' : 'withdrawn'
            const disabled = new Set([row.id])
            for (const item of next.learning ?? []) if (item.previous && disabled.has(item.previous)) { item.state = row.state; disabled.add(item.id) }
          }
        } else if (request.action === 'enable' || request.action === 'disable') {
          next.directory = canonicalDirectory(directory)
          if (request.action === 'enable') enableContinuity(next)
          else next.continuity = { enabled: false, enabledAt: Date.now(), generation: randomUUID() }
          await joinContinuity(next, sessionId, signal)
        } else if (request.action === 'revoke') {
          const selected = next.histories?.find(item => item.id === request.sourceId)
          if (!selected) throw new Error('来源不存在')
          selected.revoked = true
        } else if (request.action === 'source-preview' || request.action === 'source-confirm') {
          if (typeof request.sessionId !== 'string' || !request.sessionId || request.sessionId.length > 256 || !Array.isArray(request.seqs) || !request.seqs.length || request.seqs.length > 1000 || request.seqs.some(seq => !Number.isSafeInteger(seq) || seq < 0)) throw new Error('历史范围必须明确选择真实事件')
          const selectedSeqs = new Set(request.seqs)
          const session = await evidence.loadRaw(request.sessionId, signal)
          if (!session || session.id !== request.sessionId) throw new Error('历史范围必须明确选择真实事件')
          const events = session.snapshotEvents(), eventsBySeq = new Map(events.map(event => [event.seq, event]))
          if (request.seqs.some(seq => !eventsBySeq.has(seq)) || selectedSeqs.size !== request.seqs.length) throw new Error('历史范围必须明确选择真实事件')
          const selectedEvents = request.seqs.map(seq => eventsBySeq.get(seq)!)
          const item = { id: revisionOf(JSON.stringify([request.sessionId, request.seqs])), sessionId: request.sessionId, seqs: request.seqs, versions: selectedEvents.map(event => revisionOf(JSON.stringify(event))), revoked: false }
          const revision = revisionOf(JSON.stringify([value.revision, sessionId, item, events.filter(event => selectedSeqs.has(event.seq))]))
          const previewKey = key(directory) + ':' + sessionId
          if (request.action === 'source-preview') { previews.set(previewKey, revision); return { state: 'source-preview', source: item, revision, expectedRevision: value.revision } }
          if (previews.get(previewKey) !== revision || readBinding(directory).revision !== value.revision) throw new Error('来源预览失效，请重新预览')
          next.histories = [...(next.histories ?? []).filter(row => row.id !== item.id), item]
          previews.delete(previewKey)
        } else throw new Error('记忆来源操作无效')
        if (readBinding(directory).revision !== value.revision) throw new Error('记忆状态版本冲突，请重新查询')
        next.revision = revisionOf(randomUUID())
        signal.throwIfAborted(); assertActive(); assertAuthorized?.()
        await saveBinding(revisionOf(key(directory)), next)
        return { state: 'persisted', revision: next.revision }
      }))
      if (request.action === 'learning-list') return owner.withMemory([{ directory, sessionId }], signal, run)
      if (request.action === 'learning-confirm') return owner.withEvidence([writingScope(directory, sessionId, [], request.sourceId)], signal, run)
      if (request.action === 'sources') return owner.withEvidence([{ directory, sessionId }], signal, run)
      return run()
    },
    async dispose() {
      active = false
      evidence.dispose()
      skippedSources.clear()
      controls.clear(); observations.clear()
      for (const listener of changeListeners) { try { listener() } catch {} }
      notifyOverview(); overviewListeners.clear(); changeListeners.clear(); previews.clear()
      await Promise.allSettled(pending); await conflictDomain.close(); await assisted.dispose(); await domain.close()
    },
  }
  for (const [id, value] of table.entries()) {
    boundModuleIds.add(directoryKey(basename(value.directory)))
    try {
      if (id !== revisionOf(key(value.directory))) throw new Error('存储键不匹配')
      const next = structuredClone(readBinding(value.directory))
      const { origins } = readLedgerIndex(value.directory)
      reconcile(value.directory, next, origins)
      const sources = new Set<string>()
      for (const origin of origins.values()) if (origin) sources.add(origin.sourceId)
      const pruned = pruneUnusedSources(next, sources, conflicted)
      if (pruned || value.pendingWrite || next.records?.length !== value.records?.length) {
        next.revision = revisionOf(randomUUID())
        await saveBinding(id, next)
      }
    } catch { warn?.('Soul 启动时未能完成来源核验与清理，请检查模块及账本状态。') }
  }
  return owner
}
