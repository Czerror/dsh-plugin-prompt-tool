import type { Binding, History } from './soul-binding.ts'
import type { createSoulEvidence } from './soul-evidence.ts'
import type { ProjectView } from './soul-project.ts'
import type { RetrievalSession } from './module-retrieval.ts'
import { isRetrievalUserEvent } from './soul-events.ts'
import { revisionOf } from './module-write.ts'

type Evidence = ReturnType<typeof createSoulEvidence>
type Access = ReturnType<ProjectView['sources']>
type Records = ReturnType<ProjectView['currentRecords']>

export function latestHumanInput(session: RetrievalSession | undefined) {
  const event = session?.snapshotEvents().findLast(isRetrievalUserEvent)
  return (event as { data?: { id?: string } } | undefined)?.data?.id
}

export async function learningEvidence(evidence: Evidence, view: ProjectView, records: ReadonlyMap<string, Records[number]>,
  scope: string, refs: string[], counterRefs: string[]) {
  const access = view.sources()
  const historyAt = evidence.histories(access.histories)
  const publications = new Map(view.value.publications?.map(row => [row.id, row]))
  const available = new Set(access.documents.map(row => row.sourceId))
  const derivedRefs = new Set<string>()
  const selected = new Map<string, { origin: History; support: boolean; messages: string[] }>()
  const visit = (ref: string, support: boolean, trail: Set<string>) => {
    if (trail.has(ref)) throw new Error('学习证据循环')
    const derived = publications.get(ref)
    if (derived) {
      if (!available.has(ref)) throw new Error('学习派生来源失效')
      if (derivedRefs.has(ref)) return
      derivedRefs.add(ref)
      trail.add(ref)
      for (const child of derived.refs) visit(child, support, trail)
      trail.delete(ref)
      return
    }
    const origin = historyAt(records.get(ref)?.sourceId ?? ref)
    if (!origin || origin.source.scope !== scope) throw new Error('学习证据缺失或范围不一致')
    if (!origin.valid) throw new Error('学习证据版本变化')
    const id = origin.source.id
    if (!selected.has(id)) selected.set(id, { origin: origin.source, support, messages: [] })
  }
  for (const ref of refs) visit(ref, true, new Set())
  for (const ref of counterRefs) visit(ref, false, new Set())

  const children = new Set(view.value.participants?.filter(row => row.parent).map(row => row.sessionId))
  for (const [id, references] of Map.groupBy(selected.values(), row => row.origin.sessionId)) {
    const session = await evidence.load(id)
    const events = new Map(session?.snapshotEvents().map(event => [event.seq, event]))
    for (const { origin, messages } of references) {
      for (const [index, seq] of origin.seqs.entries()) {
        const event = events.get(seq)
        if (!event || revisionOf(JSON.stringify(event)) !== origin.versions[index]) throw new Error('学习证据版本变化')
        if (children.has(id) || !isRetrievalUserEvent(event)) continue
        const message = (event as { data?: { id?: string } }).data?.id
        if (message) messages.push(message)
      }
    }
  }
  const dependencies = new Map<string, string>(), roots = new Set<string>(), supporting = new Set<string>()
  for (const { origin, support, messages } of selected.values()) {
    dependencies.set(origin.id, revisionOf(JSON.stringify(origin)))
    for (const message of messages) {
      roots.add(message)
      if (support) supporting.add(message)
    }
  }
  return { dependencies, roots, supporting, derivedRefs }
}

export function availableSources(access: Access) {
  return new Set([...access.documents.map(row => row.sourceId), ...access.histories.map(row => row.id)])
}

export function consolidationScope(scopes: ReadonlySet<string>) {
  const projects = [...scopes].filter(scope => scope !== 'general')
  return projects.length === 1 ? projects[0]! : 'general'
}

export function consolidationPlan(value: Binding, access: Access, records: Records, refs: readonly string[]) {
  const available = availableSources(access)
  const entries = new Map(records.map(row => [row.entryId, row]))
  const recorded = new Set(records.map(row => row.sourceId))
  const publications = new Map(value.publications?.map(row => [row.id, row]))
  const sources = new Map([...(value.sources ?? []), ...(value.histories ?? [])].map(row => [row.id, row]))
  const roots = new Set<string>(), scopes = new Set<string>(), processed = new Set<string>()
  for (const ref of refs) {
    const entry = entries.get(ref)
    const derived = available.has(ref) && publications.get(ref)
    const original = available.has(ref) && sources.get(ref)
    if (original && 'automatic' in original && original.automatic && !recorded.has(original.id)) throw new Error('自动会话材料须先登记稳定条目再整理')
    if (entry) {
      roots.add(entry.sourceId)
      scopes.add(entry.scope)
      if (entry.pending) processed.add(entry.entryId)
    } else if (derived) {
      derived.roots.forEach(root => roots.add(root))
      scopes.add(derived.scope)
    } else if (original) {
      roots.add(original.id)
      scopes.add(original.scope)
    } else throw new Error('整理引用不存在、未发布、循环或已失效')
  }
  return { roots, scope: consolidationScope(scopes), processed }
}

export async function verifyConsolidationEvidence(evidence: Evidence, histories: History[], sessionId: string, rootSessionId: string) {
  const sessions = new Set(histories.map(row => row.sessionId))
  sessions.add(sessionId)
  sessions.delete(rootSessionId)
  for (const id of sessions) await evidence.load(id)
  const session = await evidence.load(rootSessionId)
  const historyAt = evidence.histories(histories)
  for (const source of histories) {
    if (!historyAt(source.id)?.valid) throw new Error('整理原始事件版本已变化')
  }
  return session
}
