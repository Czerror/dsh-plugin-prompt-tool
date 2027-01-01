import { existsSync } from 'node:fs'
import { LEDGER_PATH } from '../host/capability-resources.ts'
import { basename, join } from 'node:path'
import { createMemoryDelivery, proposeMemoryDelivery, deliverySource, messageText } from './memory-delivery.ts'
import { revisionOf as digest, namedRuleFileStamp } from '../host/module-write.ts'
import { RULES_SETTINGS_FILE } from '../host/paths.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionStateHandle } from '@deepseek-ai/dsh-session-data'
import type { MemoryStateObservation } from './record-operations.ts'
import type { ModuleToolHost } from './module-tool-target.ts'
import { assertModuleSnapshotSource } from '../host/module-install.ts'
import { readModuleFacts } from '../host/module-params.ts'
import { deriveMemoryContextParts, renderMemoryContext, validateMemoryBudget } from '../host/memory-context.ts'
import { eventMessage } from '../engine/delivery.ts'
import { pluginMessage } from '../engine/layers.ts'
import { isDelegated } from '../engine/shared.ts'
import { latestHumanInput } from '../host/memory-writing.ts'
import { memoryOverview } from '../host/memory-view.ts'
import { readMemoryDiagnostics } from '../host/memory-diagnostics.ts'
import { readLocalModuleVariables, readModuleVariables } from '../host/module-variables.ts'
import type { SessionVariableOwner } from '../host/session-variables.ts'
import type { MemoryKnowledgeOwner } from '../host/memory-knowledge.ts'
import { evaluateTemplate } from '../engine/template-evaluation.ts'
import { interpolateVariables, stripUnresolvedRefs } from '../engine/interpolate.ts'
import { readMemoryPressure } from './memory-pressure.ts'
import type { MemoryPressure } from './memory-pressure.ts'
import { createMemoryReminder, advanceReminders, emptyReminders } from './memory-reminder.ts'
import { recoveryObservationOf } from '../engine/generation-recovery.ts'
import type { RuleMemoryReminder } from '../engine/rule-runtime.ts'
import { createSourceRetrievalProvider } from './source-retrieval.ts'
import type { MemoryContextOptions } from '../engine/compile/prompt-config.ts'
import { auxiliaryDispatches } from '../engine/auxiliary-dispatch.ts'
import { readEvidenceEvent } from './memory-knowledge.ts'
import { createMemoryMaintenanceProvider, maintenanceConfig } from './memory-maintenance.ts'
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
  type SessionActivity = { time: number | null; latestUserSeq: number; latestUserId?: string; reminders: ReturnType<typeof emptyReminders> }
  const activityKey = 'promptToolMemorySessionActivity'
  let readActivity: ((session: Agent['session']) => SessionActivity | undefined) | undefined
  ctx.inject(['sessionData'], scope => {
    const sessionData = scope.sessionData
    const registration = sessionData.register<string, SessionActivity>({
      key: activityKey,
      init: (_, inheritedEventCount) => ({ time: null, latestUserSeq: -1, reminders: emptyReminders(inheritedEventCount) }),
      apply: (state, event) => {
        const reminders = advanceReminders(state.reminders, event)
        const time = activityEventTypes.has(event.type) && Number.isFinite(event.time) ? event.time : state.time
        if (event.type === 'user/message' && event.data.source.kind === 'user') {
          return { time, latestUserSeq: event.seq, latestUserId: event.data.id, reminders }
        }
        return time === state.time && reminders === state.reminders ? state : { ...state, time, reminders }
      },
    })
    let handle: SessionStateHandle<SessionActivity> | undefined
    const read = (session: Agent['session']): SessionActivity | undefined => {
      if (handle !== undefined) return handle.stateOf(session)
      const entry = sessionData.getState(session.readonlyView(), activityKey)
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
  const sessionActivityOf = (session: Agent['session']): SessionActivity | undefined => {
    try { return readActivity?.(session) } catch { return undefined }
  }
  const activityOf = (agent: Agent): string | null => {
    const time = sessionActivityOf(agent.session)?.time
    if (time !== undefined) return time === null ? null : new Date(time).toISOString()
    const events = agent.session.snapshotEvents()
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]!
      if (activityEventTypes.has(event.type) && Number.isFinite(event.time)) return new Date(event.time).toISOString()
    }
    return null
  }
  const assisted = createMemoryAssisted(ctx, () => knowledge?.(), source, session => {
    const activity = sessionActivityOf(session)
    return activity ? activity.latestUserId : latestHumanInput(session)
  })
  const budgets = new Map<string, { stamp: string; checkedAt: number; value: number }>()
  const readContextBudget = (dir: string, agent: Agent): number => {
    const key = JSON.stringify([dir, isDelegated(agent.session)])
    const hit = budgets.get(key)
    let stamp = ''
    try { stamp = namedRuleFileStamp(dir, RULES_SETTINGS_FILE) }
    catch { return hit?.value ?? validateMemoryBudget() }
    if (hit !== undefined && hit.stamp === stamp && performance.now() - hit.checkedAt < 1000) return hit.value
    let value = hit?.value ?? validateMemoryBudget()
    try {
      const facts = readModuleFacts(dir)
      if (facts.sourceMode !== 'unknown') value = maintenanceConfig(facts, agent).budgetBytes
    }
    catch {}
    budgets.set(key, { stamp, checkedAt: performance.now(), value })
    return value
  }
  const retrieval = createSourceRetrievalProvider(host, (id, seq, signal) => readEvidenceEvent(ctx, id, seq, signal), knowledge,
    agent => sessionActivityOf(agent.session)?.latestUserSeq)
  const dispatchTasks = async (members: ReadonlyMap<Agent, AbortSignal>, modules: readonly string[], messageId?: string) => {
    for (const task of auxiliaryDispatches([...members.keys()], modules, messageId ? 'turn-end' : 'interval')) {
      const { agent, moduleId: id } = task
      const signal = members.get(agent)!
      if (signal.aborted) continue
      try {
        if ('inputVariable' in task) {
          await assisted.requestTask(task, signal)
        } else if (messageId && !task.signal.aborted && task.matches()) {
          const dir = source(id, agent)
          if (!knowledge?.()?.continuityEnabled(dir) || !readModuleFacts(dir).effectiveModules?.includes('module-data')) continue
          await assisted.request(id, agent, {
            messageId, signal: AbortSignal.any([signal, task.signal]), text: task.text, inputTarget: task.inputTarget,
          })
        }
      } catch (error) {
        if (!signal.aborted && !task.signal.aborted) ctx.logger?.warn?.(`模块 ${id} 的辅助任务 ${task.task} 未执行：${String(error)}`)
      }
    }
  }
  const maintenance = createMemoryMaintenanceProvider(ctx, {
    onInterval: (members, id) => dispatchTasks(members, [id]),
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
          try {
            const dir = join(host.root, id)
            if (!owner.hasOverview(id) && !existsSync(join(dir, LEDGER_PATH))) continue
            const pending = owner.pendingCount(dir)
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
  const reminder = createMemoryReminder((id, agent) => memoryOverview(source(id, agent)), agent => sessionActivityOf(agent.session)?.reminders)
  const pressure = (dir: string, agent: Agent): MemoryPressure | { state: 'disabled' } | { state: 'unknown'; reason: string } => {
    try {
      const thresholds = maintenanceConfig(readModuleFacts(dir), agent).pressureThresholds
      return Array.isArray(thresholds) ? readMemoryPressure(ctx, agent, thresholds) : { state: 'disabled' as const }
    } catch { return { state: 'unknown' as const, reason: '水位配置或会话观测不可用' } }
  }
  ctx.provide(toolServiceName('retrieval'), retrieval)
  ctx.provide(MEMORY_MAINTENANCE_SERVICE, maintenance)
  const status = (id: string, agent: Agent) => {
    const dir = assertModuleSnapshotSource(host.root, id), ledger = memoryOverview(dir)
    return { clock: new Date().toISOString(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      sessionId: agent.session.id, activityAt: activityOf(agent),
      ledger: { total: ledger.total, open: ledger.open, pendingVersion: ledger.pendingVersion },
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
    if (!readLocalModuleVariables(dir).enabled) return undefined
    if (key === 'session.id') return agent.session.id
    if (key === 'session.audience') return (agent.session.header.delegationDepth ?? 0) > 0 ? 'subagent' : 'main'
    if (key === 'clock.iso') return new Date().toISOString()
    if (key === 'clock.timeZone') return Intl.DateTimeFormat().resolvedOptions().timeZone
    if (key === 'memory.learning') return activeLearning(dir, agent).map(row => row.text).join('\n')
    if (key === 'memory.open' || key === 'memory.total') {
      const ledger = memoryOverview(dir)
      return String(key === 'memory.open' ? ledger.open : ledger.total)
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
    if (!snapshot.enabled) return stripUnresolvedRefs(interpolateVariables(sourceText, {}, agent.session, { ctx })).text
    const session = sessionOwner().read(dir, agent.session.id)
    return evaluateTemplate(sourceText, { module: snapshot.module, moduleRefs: snapshot.moduleRefs, global: snapshot.global, sessionVariables: session.variables,
      ctx, session: agent.session, readOnly: true, sourceId: `${id}:context`, readRuntime: key => readValue(id, key, agent, signal) }).text
  }
  const contextParts = (dir: string, id: string, agent: Agent, signal: AbortSignal | undefined, body: string, options: MemoryContextOptions) => {
    const learning = options.includeLearning
      ? activeLearning(dir, agent).map(row => ({ id: 'learning:' + row.id, text: '- ' + row.text })) : []
    const budget = readContextBudget(dir, agent)
    return { budget, parts: deriveMemoryContextParts(dir, agent, budget, learning, renderSkeleton(body, dir, id, agent, signal)) }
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
      budgets.delete(JSON.stringify([join(host.root, id), isDelegated(agent.session)]))
      assisted.detached(id, agent)
    },
    readValue,
    reminder,
  }
  ctx.provide(MEMORY_CONTEXT_SERVICE, {
    ...hooks,
    status,
    assistedStatus: assisted.status,
    requestAssisted: assisted.request,
    recorded(id: string, agent: Agent, entryId: string, programCallId?: string) {
      retrieval.invalidate(agent, id)
      void maintenance.tick(id, agent)
      if (!turns.has(agent.session)) return
      const { session } = agent
      if (!programCallId || session.header.origin === 'subagent' || session.header.delegationDepth
        || sessionActivityOf(session)?.reminders.notices.includes(id)) return
      let batch = queued.get(session)
      if (!batch) { batch = []; queued.set(session, batch) }
      batch.push({ id, entryId, programCallId })
    },
    async renderChanges(id: string, agent: Agent, signal?: AbortSignal, body = '', options: MemoryContextOptions = {}) {
      const audience = (agent.session.header.delegationDepth ?? 0) > 0 ? 'subagent' : 'main'
      const previous = await acceptedDelivery(agent.session, id, audience, signal, options)
      const { parts, budget } = contextParts(source(id, agent, signal), id, agent, signal, body, options)
      const proposal = proposeMemoryDelivery(parts, previous, audience, budget)
      if (proposal) recordRendered(id, agent, proposal.text)
      return proposal
    },
    render(id: string, agent: Agent, signal?: AbortSignal, body = '', options: MemoryContextOptions = {}) {
      const { parts } = contextParts(source(id, agent, signal), id, agent, signal, body, options)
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
    try {
      const owner = knowledge?.()
      if (!owner) return decision
      const messages = [...decision.messages]
      for (const [id, rows] of missing) {
        const ids = owner.pendingEntryIds(source(id, agent), session.id, new Set(rows.map(row => row.entryId)))
        if (!ids.length) continue
        const refs = ids.slice(0, 2).map(entryId => id + ' / ' + entryId)
        messages.push(pluginMessage('memory-ledger-receipt', refs.join('\n'), '待整理记录', { moduleId: id, memoryLedgerReceipt: true }))
      }
      return { ...decision, messages }
    } catch {
      if (!signal.aborted && active) ctx.logger?.warn?.('无法核验待整理记录，已跳过本次提醒。')
      return decision
    }
  }, { prepend: true }))
  ctx.effect(() => ctx.on('session/event', (session, event) => {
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
      void dispatchTasks(new Map([[agent, idleTurn]]), moduleIds(agent.id), turn.messageId).catch(error => {
        if (!idleTurn.aborted) ctx.logger?.warn?.('辅助任务失败：' + String(error))
      })
    }
    if (event.type !== 'user/message' || !session.isOwnSeq(event.seq)) return
    const observed = eventMessage(event)?.source
    const changeSource = deliverySource(observed)
    if (changeSource) {
      if (!session.surface.nodes.includes(event.seq)) return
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
  return {
    status: (exec, id) => status(id, exec.agent!),
    check(exec, id) {
      const agent = exec.agent!, key = keyOf(id, agent)
      const diagnostics = readMemoryDiagnostics(assertModuleSnapshotSource(host.root, id), {
        index: retrieval.status(agent, id),
        contextRenderedAt: rendered.get(key)?.at, contextDeliveredAt: delivered.get(key),
        maintenance: maintenance.status(id, agent), recovery: recoveryObservationOf(agent),
      })
      return { ...diagnostics, checks: diagnostics.checks.map(check => ({ ...check })) }
    },
  }
}
