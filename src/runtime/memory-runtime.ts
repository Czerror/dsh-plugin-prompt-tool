import { basename, join } from 'node:path'
import { createMemoryDelivery, proposeMemoryDelivery, deliverySource, messageText } from './memory-delivery.ts'
import { revisionOf as digest, namedRuleFileStamp } from '../host/module-write.ts'
import { RULES_SETTINGS_FILE } from '../host/paths.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionStateHandle } from '@deepseek-ai/dsh-session-data'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { MemoryStateObservation } from './record-operations.ts'
import type { ModuleToolHost } from './module-tool-target.ts'
import { assertModuleSnapshotSource } from '../host/module-install.ts'
import { readModuleFacts } from '../host/module-params.ts'
import { deriveMemoryContextParts, renderMemoryContext, validateSelfBudget } from '../host/memory-context.ts'
import { eventMessage } from '../engine/delivery.ts'
import { pluginMessage } from '../engine/layers.ts'
import { readModuleFile } from '../host/module-files.ts'
import { memoryOverview } from '../host/memory-view.ts'
import { readMemoryDiagnostics } from '../host/memory-diagnostics.ts'
import { readSoulUpgradePreview } from '../host/soul-upgrade.ts'
import { readModuleVariables } from '../host/module-variables.ts'
import type { SessionVariableOwner } from '../host/session-variables.ts'
import { isRetrievalUserEvent } from '../host/module-retrieval.ts'
import type { MemoryKnowledgeOwner } from '../host/memory-knowledge.ts'
import { evaluateTemplate } from '../engine/template-evaluation.ts'
import { interpolateVariables, stripUnresolvedRefs } from '../engine/interpolate.ts'
import { readMemoryPressure } from './memory-pressure.ts'
import type { MemoryPressure } from './memory-pressure.ts'
import { createMemoryReminder } from './memory-reminder.ts'
import { recoveryObservationOf } from '../engine/generation-recovery.ts'
import type { RuleMemoryReminder } from '../engine/rule-runtime.ts'
import { createSourceRetrievalProvider } from './source-retrieval.ts'
import { auxiliaryDispatch, MEMORY_ORGANIZE_TASK } from '../engine/auxiliary-dispatch.ts'
import { loadKnowledgeSession } from './memory-knowledge.ts'
import { createMemoryMaintenanceProvider } from './memory-maintenance.ts'
import { createMemoryAssisted } from './memory-assisted.ts'
import type { SessionActivitiesService, SessionActivityProducerItem } from './session-activities.ts'
import { SESSION_ACTIVITIES_SERVICE, MEMORY_MAINTENANCE_SERVICE, MEMORY_CONTEXT_SERVICE, toolServiceName } from '../engine/service-names.ts'

export interface MemoryRuntimeHooks {
  reminder: RuleMemoryReminder
  readValue(id: string, key: string, agent: Agent, signal?: AbortSignal): string | undefined
  detached(id: string, agent: Agent): void
}

export function installMemoryRuntime(ctx: Context, host: ModuleToolHost, moduleIds: (id: string) => readonly string[], sessions: () => SessionVariableOwner | undefined, knowledge?: () => MemoryKnowledgeOwner | undefined): MemoryStateObservation {
  let active = true
  const sessionOwner = (): SessionVariableOwner => {
    const owner = sessions?.()
    if (owner === undefined) throw new Error('会话变量持久化依赖不可用，不能读取当前状态')
    return owner
  }
  const rendered = new Map<string, { at: string; candidates: string[]; sessionId: string }>()
  const acceptedDelivery = createMemoryDelivery()
  const turns = new WeakMap<Agent['session'], { messageId?: string }>()
  const queued = new WeakMap<Agent['session'], Array<{ id: string; entryId: string; programCallId: string; missing?: boolean }>>()
  const reminded = new WeakSet<Agent['session']>()
  const noticePlugin = 'memory-ledger-receipt'
  const noticeKind = `plugin:${noticePlugin}` as const
  const delivered = new Map<string, string>()
  const recordDelivery = (key: string, time: number) => {
    delivered.set(key, new Date(time).toISOString())
    if (delivered.size > 1024) delivered.delete(delivered.keys().next().value!)
  }
  const source = (id: string, agent: Agent, signal?: AbortSignal): string => {
    signal?.throwIfAborted()
    if (!active || !agent?.session?.id || !moduleIds(agent.id).includes(id)) throw new Error('上下文来源模块未参与本Agent装配')
    return assertModuleSnapshotSource(host.root, id)
  }
  const keyOf = (id: string, agent: Agent): string => JSON.stringify([id, agent.session.id])
  const unavailable = new WeakMap<Agent, Set<string>>()
  const reportUnavailable = (agent: Agent, id: string) => {
    let ids = unavailable.get(agent)
    if (!ids) unavailable.set(agent, ids = new Set())
    if (ids.has(id)) return
    ids.add(id)
    ctx.logger?.warn?.(`模块 ${id} 的共享记忆暂不可用，已跳过相关资料。`)
  }
  let watchOverview: ((owner: MemoryKnowledgeOwner | undefined) => void) | undefined
  const activityEventTypes = new Set(['user/message', 'assistant/message', 'tool/call', 'tool/result', 'step/start', 'turn/end'])
  type SessionActivity = { time: number | null; latestUserSeq: number; ledgerNotice?: boolean }
  const activityKey = 'promptToolMemorySessionActivity'
  let readActivity: ((agent: Agent) => SessionActivity | undefined) | undefined
  ctx.inject(['sessionData'], scope => {
    const sessionData = scope.sessionData
    const registration = sessionData.register<string, SessionActivity>({
      key: activityKey,
      init: () => ({ time: null, latestUserSeq: -1 }),
      apply: (state, event) => {
        if (!activityEventTypes.has(event.type)) return state
        const time = Number.isFinite(event.time) ? event.time : state.time
        const latestUserSeq = isRetrievalUserEvent(event) ? event.seq : state.latestUserSeq
        if (event.type === 'user/message' && event.data.source.kind === noticeKind) return { time, latestUserSeq, ledgerNotice: true }
        return time === state.time && latestUserSeq === state.latestUserSeq ? state : { ...state, time, latestUserSeq }
      },
    })
    let handle: SessionStateHandle<SessionActivity> | undefined
    const read = (agent: Agent): SessionActivity | undefined => {
      if (handle !== undefined) return handle.stateOf(agent.session)
      const entry = sessionData.getState(agent.session.readonlyView(), activityKey)
      if (entry?.meta.registered && !entry.meta.error) return entry.value as SessionActivity
    }
    readActivity = read
    void registration.then(value => {
      if (readActivity === read) handle = value
    }, () => {})
    scope.effect(() => () => {
      if (readActivity === read) readActivity = undefined
      return registration()
    })
  })
  const sessionActivityOf = (agent: Agent): SessionActivity | undefined => {
    try { return readActivity?.(agent) } catch { return undefined }
  }
  const activityOf = (agent: Agent): string | null => {
    const time = sessionActivityOf(agent)?.time
    if (time !== undefined) return time === null ? null : new Date(time).toISOString()
    const events = agent.session.snapshotEvents()
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]!
      if (activityEventTypes.has(event.type) && Number.isFinite(event.time)) return new Date(event.time).toISOString()
    }
    return null
  }
  const assisted = createMemoryAssisted(ctx, () => knowledge?.(), source)
  const budgets = new Map<string, { stamp: string; checkedAt: number; value: number }>()
  const readSelfBudget = (dir: string): number => {
    const hit = budgets.get(dir)
    let stamp = ''
    try { stamp = namedRuleFileStamp(dir, RULES_SETTINGS_FILE) }
    catch { return hit?.value ?? validateSelfBudget() }
    if (hit !== undefined && hit.stamp === stamp && performance.now() - hit.checkedAt < 1000) return hit.value
    let value = hit?.value ?? validateSelfBudget()
    try {
      const facts = readModuleFacts(dir)
      if (facts.sourceMode !== 'unknown') value = validateSelfBudget(facts.effectiveConfigs?.['memory-maintenance']?.budgetBytes)
    }
    catch {}
    budgets.set(dir, { stamp, checkedAt: performance.now(), value })
    return value
  }
  const retrieval = createSourceRetrievalProvider(host, (id, signal) => loadKnowledgeSession(ctx, id, signal), knowledge,
    agent => sessionActivityOf(agent)?.latestUserSeq)
  const overview = (dir: string) => knowledge?.()?.overview(dir) ?? memoryOverview(dir)
  const maintenance = createMemoryMaintenanceProvider(ctx, {
    overview,
    refreshRetrieval: async (agent, id, signal) => retrieval.status(agent, id).state === 'disabled'
      ? { state: 'disabled' } : retrieval.refresh(agent, id, signal),
  })
  ctx.inject([SESSION_ACTIVITIES_SERVICE], scope => {
    const activities = scope.get(SESSION_ACTIVITIES_SERVICE) as SessionActivitiesService
    scope.effect(() => activities.registerProducer(assisted.producer))
    scope.effect(() => activities.registerProducer(maintenance.producer))
    scope.effect(() => activities.registerProducer({
      id: 'memory-overview',
      label: '待整理',
      list(sessionId) {
        const agent = (ctx.get('agents') as { get(id: string): Agent | undefined } | undefined)?.get(sessionId)
        const owner = knowledge?.()
        watchOverview?.(owner)
        const items: SessionActivityProducerItem[] = []
        if (!agent || !owner) return items
        for (const id of moduleIds(agent.id)) {
          if (!owner.hasOverview(id)) continue
          try {
            const dir = join(host.root, id), pending = owner.pendingCount(dir)
            if (pending !== undefined) items.push({
              id, state: 'pending', value: String(pending), exposeValue: true, status: 'inactive',
              text: `待整理 ${pending} 条 · ${id}`,
              navigate: { kind: pending > 0 && owner.continuityEnabled(dir) ? 'memory-organize' : 'workbench', moduleId: id },
            })
          } catch {}
        }
        return items
      },
      subscribe(notify) {
        let current: MemoryKnowledgeOwner | undefined, release: (() => void) | undefined
        watchOverview = owner => {
          if (current === owner) return
          release?.()
          current = owner
          release = owner?.onOverviewChange(notify)
        }
        watchOverview(knowledge?.())
        return () => { release?.(); watchOverview = undefined }
      },
    }))
  })
  const reminder = createMemoryReminder((id, agent) => overview(source(id, agent as Agent)))
  const pressure = (dir: string, agent: Agent): MemoryPressure | { state: 'disabled' } | { state: 'unknown'; reason: string } => {
    try {
      const thresholds = readModuleFacts(dir).effectiveConfigs?.['memory-maintenance']?.pressureThresholds
      return Array.isArray(thresholds) ? readMemoryPressure(ctx, agent, thresholds) : { state: 'disabled' as const }
    } catch { return { state: 'unknown' as const, reason: '水位配置或会话观测不可用' } }
  }
  ctx.provide(toolServiceName('retrieval'), retrieval)
  ctx.provide(MEMORY_MAINTENANCE_SERVICE, maintenance)
  const status = (id: string, agent: Agent) => {
    const dir = source(id, agent), ledger = overview(dir)
    return { clock: new Date().toISOString(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      sessionId: agent.session.id, activityAt: activityOf(agent),
      ledger: { total: ledger.total, open: ledger.open, pendingReview: ledger.pendingReview, initialized: ledger.initialized, pendingVersion: ledger.pendingVersion },
      index: { ...retrieval.status(agent, id) }, pressure: pressure(dir, agent),
      renderedAt: rendered.get(keyOf(id, agent))?.at ?? null, deliveredAt: delivered.get(keyOf(id, agent)) ?? null }
  }
  const activeLearning = (dir: string, agent: Agent) => {
    const owner = knowledge?.()
    if (!owner?.hasOverview(basename(dir))) return []
    try { return owner.learning(dir) }
    catch { reportUnavailable(agent, basename(dir)); return [] }
  }
  const readValue = (id: string, key: string, agent: Agent, signal?: AbortSignal): string | undefined => {
    const dir = source(id, agent, signal)
    if (!readModuleVariables(dir).enabled) return undefined
    if (key === 'session.id') return agent.session.id
    if (key === 'session.audience') return (agent.session.header.delegationDepth ?? 0) > 0 ? 'subagent' : 'main'
    if (key === 'clock.iso') return new Date().toISOString()
    if (key === 'clock.timeZone') return Intl.DateTimeFormat().resolvedOptions().timeZone
    if (key.startsWith('soul.')) key = 'memory.' + key.slice(5)
    if (key === 'memory.learning') return activeLearning(dir, agent).map(row => row.text).join('\n')
    if (key === 'memory.open' || key === 'memory.pendingReview' || key === 'memory.total') {
      const ledger = overview(dir)
      return String(key === 'memory.open' ? ledger.open : key === 'memory.pendingReview' ? ledger.pendingReview : ledger.total)
    }
    if (key === 'index.state' || key === 'index.observedAt') {
      const index = retrieval.status(agent, id)
      return key === 'index.state' ? index.state : index.observedAt
    }
    if (key === 'pressure.state' || key === 'pressure.ratio') {
      const water = pressure(dir, agent)
      return key === 'pressure.state' ? water.state : water.state === 'known' ? String(water.ratio) : undefined
    }
    return undefined
  }
  const renderSkeleton = (sourceText: string, dir: string, id: string, agent: Agent, signal?: AbortSignal) => {
    if (!sourceText.includes('{{')) return sourceText
    const snapshot = readModuleVariables(dir)
    if (!snapshot.enabled) return stripUnresolvedRefs(interpolateVariables(sourceText, {}, agent.session)).text
    const session = sessionOwner().read(dir, agent.session.id)
    return evaluateTemplate(sourceText, { module: snapshot.module, global: snapshot.global, sessionVariables: session.variables,
      session: agent.session, readOnly: true, sourceId: `${id}:context`, readRuntime: key => readValue(id, key, agent, signal) }).text
  }
  const contextParts = (dir: string, id: string, agent: Agent, signal: AbortSignal | undefined, body: string, legacy: boolean) => {
    const text = legacy ? [readModuleFile(dir, 'data/SELF.src.md').content, body].filter(Boolean).join('\n\n') : body
    const learning = activeLearning(dir, agent).map(row => ({ id: 'learning:' + row.id, text: '- ' + row.text }))
    const budget = readSelfBudget(dir)
    return { budget, parts: deriveMemoryContextParts(dir, agent, budget, learning, [], renderSkeleton(text, dir, id, agent, signal)) }
  }
  const recordRendered = (id: string, agent: Agent, text: string) => {
    const key = keyOf(id, agent)
    if (rendered.size >= 1024 && !rendered.has(key)) rendered.delete(rendered.keys().next().value!)
    const candidates = [...(rendered.get(key)?.candidates ?? []), digest(text)].slice(-16)
    rendered.set(key, { at: new Date().toISOString(), candidates, sessionId: agent.session.id })
  }
  const hooks: MemoryRuntimeHooks = {
    detached(id, agent) {
      unavailable.get(agent)?.delete(id)
      budgets.delete(join(host.root, id))
      assisted.detached(id, agent)
    },
    readValue,
    reminder,
  }
  ctx.provide(MEMORY_CONTEXT_SERVICE, {
    ...hooks,
    status,
    assistedStatus: assisted.status,
    requestAssisted: (id: string, agent: Agent) => assisted.request(id, agent),
    recorded(id: string, agent: Agent, entryId: string, programCallId?: string) {
      retrieval.invalidate(agent, id)
      void maintenance.tick(id, agent)
      if (!turns.has(agent.session)) return
      const { session } = agent
      if (!programCallId || session.header.origin === 'subagent' || session.header.delegationDepth
        || reminded.has(session) || sessionActivityOf(agent)?.ledgerNotice) return
      let batch = queued.get(session)
      if (!batch) { batch = []; queued.set(session, batch) }
      batch.push({ id, entryId, programCallId })
    },
    async renderChanges(id: string, agent: Agent, signal?: AbortSignal, body = '', legacy = false) {
      const audience = (agent.session.header.delegationDepth ?? 0) > 0 ? 'subagent' : 'main'
      const previous = await acceptedDelivery(agent.session, id, audience, signal)
      const { parts, budget } = contextParts(source(id, agent, signal), id, agent, signal, body, legacy)
      const proposal = proposeMemoryDelivery(parts, previous, audience, budget)
      if (proposal) recordRendered(id, agent, proposal.text)
      return proposal
    },
    committed: (id: string, agent: Agent) => {
      source(id, agent)
      retrieval.invalidateModule(id)
      void maintenance.tick(id)
      return { state: maintenance.status(id).state === 'disabled' ? 'stale-maintenance-disabled' : 'refresh-pending' }
    },
    render(id: string, agent: Agent, signal?: AbortSignal, body = '', legacy = false) {
      const { parts } = contextParts(source(id, agent, signal), id, agent, signal, body, legacy)
      const text = renderMemoryContext(parts)
      recordRendered(id, agent, text)
      return text
    },
  })
  ctx.effect(() => ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    const { session } = agent
    const batch = queued.get(session)
    if (!batch || decision.kind === 'reject' || signal.aborted || !active) return decision
    queued.delete(session)
    const missing = Map.groupBy(batch.filter(row => row.missing), row => row.id)
    if (!missing.size) return decision
    const turn = turns.get(session)
    try {
      const owner = knowledge?.()
      if (!owner) return decision
      const refs: string[] = []
      for (const [id, rows] of missing) {
        const ids = owner.pendingEntryIds(source(id, agent), session.id, new Set(rows.map(row => row.entryId)))
        for (const entryId of ids) {
          refs.push(id + ' / ' + entryId)
          if (refs.length === 2) break
        }
        if (refs.length === 2) break
      }
      if (!refs.length || signal.aborted || !active || turns.get(session) !== turn) return decision
      const notice = pluginMessage(noticePlugin, refs.join('\n'), '待整理记录')
      notice.source = { ...notice.source, kind: noticeKind, plugin: noticePlugin }
      return { ...decision, messages: [...decision.messages, notice] }
    } catch {
      if (!signal.aborted && active) ctx.logger?.warn?.('无法核验 待整理记录，已跳过本次提醒。')
      return decision
    }
  }, { prepend: true }))
  ctx.effect(() => ctx.on('session/event', (session, event) => {
    if (event.type === 'user/message' && event.data.source.kind === noticeKind) reminded.add(session)
    if (event.type === 'tool/result') {
      const batch = queued.get(session)
      const { message } = event.data
      if (batch && !message.isError) for (const row of batch) {
        if (row.programCallId === message.toolCallId) row.missing = !message.content.some(block => block.type === 'text' && block.text.includes(row.entryId))
      }
    }
    if (event.type === 'turn/start') turns.set(session, {})
    const turn = turns.get(session)
    if (turn && event.type === 'user/message' && event.data.source.kind === 'user') turn.messageId = event.data.id
    if (event.type === 'turn/end') { turns.delete(session); queued.delete(session) }
    if (event.type === 'turn/end' && turn?.messageId && session.header.origin !== 'subagent'
      && !session.header.delegationDepth && ['completed', 'no-visible-output'].includes(event.data.reason?.kind ?? '')) {
      const agent = ctx.get('agents')?.get(session.id)
      if (!agent) return
      const idleTurn = assisted.untilNextInput(agent)
      if (!idleTurn) return
      for (const id of moduleIds(agent.id)) {
        const dispatch = auxiliaryDispatch(agent, id, MEMORY_ORGANIZE_TASK)
        if (!dispatch) continue
        try {
          const dir = source(id, agent)
          if (!knowledge?.()?.continuityEnabled(dir) || !readModuleFacts(dir).effectiveModules?.includes('module-data')) continue
          void assisted.request(id, agent, {
            messageId: turn.messageId, signal: AbortSignal.any([idleTurn, dispatch.signal]), inputTarget: dispatch.inputTarget,
          }).catch(error => ctx.logger?.warn?.('记忆整理失败：' + String(error)))
        } catch (error) { ctx.logger?.warn?.('记忆整理失败：' + String(error)) }
      }
    }
    if (event.type !== 'user/message') return
    const observed = eventMessage(event)?.source
    const changeSource = deliverySource(observed)
    if (changeSource) {
      if (changeSource.sessionId !== session.id || !session.surface.nodes.includes(event.seq)) return
      const message = session.deriveEventMessage(event), text = messageText(message)
      const key = JSON.stringify([changeSource.moduleId, session.id])
      if (deliverySource(message?.source)?.memoryDelivery.digest === changeSource.memoryDelivery.digest
        && text !== undefined && rendered.get(key)?.candidates.includes(digest(text))) recordDelivery(key, event.time)
      return
    }
    if (observed?.kind !== 'runtime-context' || observed.form !== 'snapshot' || !session.surface.nodes.includes(event.seq)) return
    for (const [key, candidate] of rendered) if (candidate.sessionId === session.id
      && observed.sections?.some(section => typeof section.text === 'string' && candidate.candidates.includes(digest(section.text)))) {
      recordDelivery(key, event.time)
    }
  }))
  ctx.effect(() => () => { active = false; assisted.dispose(); maintenance.dispose(); budgets.clear(); rendered.clear(); delivered.clear() })
  const observe = (exec: ToolExecution, id: string) => {
    if (!exec.agent) throw new Error('记忆状态缺少实际Agent')
    return status(id, exec.agent)
  }
  return { status: observe, check: async (exec, id, includeUpgrade) => {
    if (!exec.agent) throw new Error('记忆状态缺少实际Agent')
    const agent = exec.agent, dir = source(id, agent), key = keyOf(id, agent)
    const diagnostics = readMemoryDiagnostics(dir, { index: retrieval.status(agent, id),
      contextRenderedAt: rendered.get(key)?.at, contextDeliveredAt: delivered.get(key),
      maintenance: maintenance.status(id, agent), recovery: recoveryObservationOf(agent) }, overview)
    const sessionId = agent.session.id
    const upgrade = includeUpgrade ? readSoulUpgradePreview(dir) : { status: 'not-applicable' as const }
    if (source(id, agent, exec.signal) !== dir || agent.session.id !== sessionId) throw new Error('记忆诊断来源或会话已变化')
    return { ...diagnostics, checks: diagnostics.checks.map(check => ({ ...check })),
      upgrade: upgrade.status === 'not-applicable' ? { status: includeUpgrade ? upgrade.status : 'not-requested', expectedRevision: null, conflicts: [], candidate: null, files: [], apply: null } : { status: upgrade.status, expectedRevision: upgrade.expectedRevision, conflicts: upgrade.conflicts,
        candidate: upgrade.candidate, files: upgrade.files.map(file => ({ ...file })), apply: upgrade.apply } }
  } }
}
