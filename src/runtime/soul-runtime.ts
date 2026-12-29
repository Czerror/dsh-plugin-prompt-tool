import { basename, join } from 'node:path'
import { createSoulDelivery, proposeSoulDelivery, deliverySource, messageText } from './soul-delivery.ts'
import { revisionOf as digest, namedRuleFileStamp } from '../host/module-write.ts'
import { RULES_SETTINGS_FILE } from '../host/paths.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionStateHandle } from '@deepseek-ai/dsh-session-data'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { SoulStateObservation } from './manage-soul.ts'
import type { ModuleToolHost } from './module-tool-target.ts'
import { assertModuleSnapshotSource } from '../host/module-install.ts'
import { readModuleFacts } from '../host/module-params.ts'
import { deriveSoulSelfParts, renderSoulSelf, validateSelfBudget } from '../host/soul-self.ts'
import { eventMessage } from '../engine/delivery.ts'
import { pluginMessage } from '../engine/layers.ts'
import { readSoulState } from '../host/soul-state.ts'
import { readSoulLedgerProjection } from '../host/soul-ledger.ts'
import { readSoulDiagnostics } from '../host/soul-diagnostics.ts'
import { readSoulUpgradePreview } from '../host/soul-upgrade.ts'
import { readModuleVariables } from '../host/module-variables.ts'
import type { SessionVariableOwner } from '../host/session-variables.ts'
import { isRetrievalUserEvent } from '../host/module-retrieval.ts'
import type { SoulKnowledgeOwner } from '../host/soul-knowledge.ts'
import { evaluateTemplate } from '../engine/template-evaluation.ts'
import { interpolateVariables, stripUnresolvedRefs } from '../engine/interpolate.ts'
import { readSoulPressure } from './soul-pressure.ts'
import type { SoulPressure } from './soul-pressure.ts'
import { createSoulReminder } from './soul-reminder.ts'
import { recoveryObservationOf } from '../engine/generation-recovery.ts'
import type { RuleSoulReminder } from '../engine/rule-runtime.ts'
import { createSourceRetrievalProvider } from './source-retrieval.ts'
import { visibleSessionVariables } from './module-variable-adapter.ts'
import { auxiliaryDispatch, SOUL_ORGANIZE_TASK } from '../engine/auxiliary-dispatch.ts'
import { soulPermissions } from '../engine/soul-permissions.ts'
import { captureSoulPermissions, loadKnowledgeSession } from './soul-knowledge.ts'
import { createSoulMaintenanceProvider } from './soul-maintenance.ts'
import { createSoulAssisted } from './soul-assisted.ts'
import type { SessionActivitiesService, SessionActivityProducerItem } from './session-activities.ts'
import { SESSION_ACTIVITIES_SERVICE, SOUL_MAINTENANCE_SERVICE, SOUL_SELF_SERVICE, toolServiceName } from '../engine/service-names.ts'

export interface SoulRuntimeHooks {
  reminder: RuleSoulReminder
  readValue(id: string, key: string, agent: Agent, signal?: AbortSignal): string | undefined
  attached(id: string, agent: Agent, boundary: number): Promise<void>
  detached(id: string, agent: Agent): void
  withMemory<T>(ids: readonly string[], agent: Agent, signal: AbortSignal | undefined, invoke: () => Promise<T>): Promise<T>
}

export function installSoulRuntime(ctx: Context, host: ModuleToolHost, moduleIds: (id: string) => readonly string[], sessions: () => SessionVariableOwner | undefined, knowledge?: () => SoulKnowledgeOwner | undefined): SoulStateObservation {
  let active = true
  const sessionOwner = (): SessionVariableOwner => {
    const owner = sessions?.()
    if (owner === undefined) throw new Error('会话变量持久化依赖不可用，不能读取当前状态')
    return owner
  }
  const rendered = new Map<string, { at: string; candidates: string[]; sessionId: string }>()
  const acceptedDelivery = createSoulDelivery()
  const turns = new WeakMap<Agent['session'], { messageId?: string }>()
  const queued = new WeakMap<Agent['session'], Array<{ id: string; entryId: string; programCallId: string; missing?: boolean }>>()
  const reminded = new WeakSet<Agent['session']>()
  const noticePlugin = 'soul-ledger-receipt'
  const noticeKind = `plugin:${noticePlugin}` as const
  const delivered = new Map<string, string>()
  const recordDelivery = (key: string, time: number) => {
    delivered.set(key, new Date(time).toISOString())
    if (delivered.size > 1024) delivered.delete(delivered.keys().next().value!)
  }
  const source = (id: string, agent: Agent, signal?: AbortSignal): string => {
    signal?.throwIfAborted()
    if (!active || !agent?.session?.id || !moduleIds(agent.id).includes(id)) throw new Error('SELF来源模块未参与本Agent装配')
    return assertModuleSnapshotSource(host.root, id)
  }
  const keyOf = (id: string, agent: Agent): string => JSON.stringify([id, agent.session.id])
  const unavailable = new WeakMap<Agent, Set<string>>()
  const reportUnavailable = (agent: Agent, id: string) => {
    let ids = unavailable.get(agent)
    if (!ids) unavailable.set(agent, ids = new Set())
    if (ids.has(id)) return
    ids.add(id)
    ctx.logger?.warn?.(`Soul 模块 ${id} 的共享记忆暂不可用，已跳过相关资料。`)
  }
  const withMemory = async <T>(ids: readonly string[], agent: Agent, signal: AbortSignal | undefined, callback: () => T | Promise<T>): Promise<T> => {
    const owner = knowledge?.()
    signal?.throwIfAborted()
    const skipped = new Set<string>()
    const scopes = ids.filter(id => owner?.hasOverview(id)).map(id => ({
      id, directory: source(id, agent, signal), sessionId: agent.session.id,
      ...captureSoulPermissions(agent, id, ['memory', 'evidence']),
      onUnavailable() { skipped.add(id); reportUnavailable(agent, id) },
    }))
    const consume = () => {
      if (knowledge?.() !== owner) throw new Error('学习持久状态已变化')
      for (const scope of scopes) {
        if (skipped.has(scope.id)) continue
        scope.verify()
        source(scope.id, agent, signal)
        unavailable.get(agent)?.delete(scope.id)
      }
      return callback()
    }
    return owner && scopes.length ? owner.withMemory(scopes, signal, consume) : consume()
  }
  let watchOverview: ((owner: SoulKnowledgeOwner | undefined) => void) | undefined
  const starting = new WeakMap<Agent, { fresh: boolean; boundaries: Map<string, number> }>()
  ctx.effect(() => ctx.on('agent/created', ({ agent, source }) => {
    if (agent.session.header.origin === 'subagent') starting.set(agent, { fresh: source === 'startup', boundaries: new Map() })
    return undefined
  }, { prepend: true }))
  const admit = async (id: string, agent: Agent, seq?: number, attached = false, atDispatch = false) => {
    const dir = source(id, agent), owner = knowledge?.()
    watchOverview?.(owner)
    if (!owner || !owner.hasOverview(id)) return
    if (!owner.continuityEnabled(dir)) {
      if (owner.bindingState(dir) === 'unavailable') reportUnavailable(agent, id)
      return
    }
    const { origin, parentSession, delegationDepth } = agent.session.header
    const isSubagent = origin === 'subagent' || (delegationDepth ?? 0) > 0
    const parentId = isSubagent ? parentSession : undefined
    if (isSubagent && !parentId) throw new Error('子代理缺少真实父会话')
    let parentAccess
    if (parentId) {
      const subagents = ctx.get('subagents')
      const agents = ctx.get('agents')
      const parent = agents?.get(parentId)
      if (!parent || !subagents || agents?.get(agent.id) !== agent) throw new Error('子代理真实委派关系不可核实')
      const pending = starting.get(agent)
      if (pending && attached && seq !== undefined) {
        pending.boundaries.set(id, seq)
        return
      }
      if (subagents.rootOf(parent) !== subagents.rootOf(agent)) throw new Error('子代理真实委派关系不可核实')
      source(id, parent)
      parentAccess = { ...soulPermissions(parent, id), atDispatch }
    }
    await owner.observe(dir, agent.session.id, seq, parentId, () => { source(id, agent) }, attached, parentAccess)
    source(id, agent)
  }
  ctx.effect(() => ctx.on('subagent/start', ({ id, parentSessionId, local }) => {
    if (!local) return
    const agent = ctx.get('agents')?.get(id)
    if (!agent || agent.session.header.parentSession !== parentSessionId) return
    const pending = starting.get(agent)
    if (!pending) return
    starting.delete(agent)
    for (const moduleId of moduleIds(agent.id)) {
      const seq = pending.boundaries.get(moduleId) ?? agent.session.seq
      void admit(moduleId, agent, seq, true, pending.fresh).catch(error => ctx.logger?.warn?.(`模块参与界线登记失败：${String(error)}`))
    }
  }))
  const activityEventTypes = new Set(['user/message', 'assistant/message', 'tool/call', 'tool/result', 'step/start', 'turn/end'])
  type SessionActivity = { time: number | null; latestUserSeq: number; ledgerNotice?: boolean }
  const activityKey = 'promptToolSoulSessionActivity'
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
  const assisted = createSoulAssisted(ctx, () => knowledge?.(), source, admit)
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
      if (facts.sourceMode !== 'unknown') value = validateSelfBudget(facts.effectiveConfigs?.['soul-maintenance']?.budgetBytes)
    }
    catch {}
    budgets.set(dir, { stamp, checkedAt: performance.now(), value })
    return value
  }
  const retrieval = createSourceRetrievalProvider(host, (id, signal) => loadKnowledgeSession(ctx, id, signal), knowledge,
    agent => sessionActivityOf(agent)?.latestUserSeq)
  const maintenance = createSoulMaintenanceProvider(ctx, {
    refreshRetrieval: (agent, id, signal) => retrieval.refresh(agent, id, signal),
    withMemory: (id, agent, signal, callback) => withMemory([id], agent, signal, callback),
    bound: directory => knowledge !== undefined && knowledge()?.bindingState(directory) !== 'unbound',
  })
  ctx.inject([SESSION_ACTIVITIES_SERVICE], scope => {
    const activities = scope.get(SESSION_ACTIVITIES_SERVICE) as SessionActivitiesService
    scope.effect(() => activities.registerProducer(assisted.producer))
    scope.effect(() => activities.registerProducer(maintenance.producer))
    scope.effect(() => activities.registerProducer({
      id: 'soul-overview',
      label: 'Soul 待整理',
      list(sessionId) {
        const agent = (ctx.get('agents') as { get(id: string): Agent | undefined } | undefined)?.get(sessionId)
        const owner = knowledge?.()
        watchOverview?.(owner)
        const items: SessionActivityProducerItem[] = []
        if (!agent || !owner) return items
        for (const id of moduleIds(agent.id)) {
          if (!owner.hasOverview(id) || !soulPermissions(agent, id).overview) continue
          try {
            const dir = join(host.root, id), pending = owner.pendingCount(dir)
            if (pending !== undefined) items.push({
              id, state: 'pending', value: String(pending), exposeValue: true, status: 'inactive',
              text: `Soul 待整理 ${pending} 条 · ${id}`,
              navigate: { kind: pending > 0 && owner.continuityEnabled(dir) ? 'soul-organize' : 'workbench', moduleId: id },
            })
          } catch {}
        }
        return items
      },
      subscribe(notify) {
        let current: SoulKnowledgeOwner | undefined, release: (() => void) | undefined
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
  const localLedgerAllowed = (dir: string): boolean => {
    if (!knowledge) return true
    const owner = knowledge()
    return owner?.bindingState(dir) === 'unbound'
  }
  const reminder = createSoulReminder((id, agent) => {
    const dir = source(id, agent as Agent)
    if (soulPermissions(agent as Agent, id).memory !== 'global' || !localLedgerAllowed(dir)) throw new Error('当前账本不可用于自动提醒')
    return readSoulLedgerProjection(dir)
  })
  const pressure = (dir: string, agent: Agent): SoulPressure | { state: 'disabled' } | { state: 'unknown'; reason: string } => {
    try {
      const thresholds = readModuleFacts(dir).effectiveConfigs?.['soul-maintenance']?.pressureThresholds
      return Array.isArray(thresholds) ? readSoulPressure(ctx, agent, thresholds) : { state: 'disabled' as const }
    } catch { return { state: 'unknown' as const, reason: '水位配置或会话观测不可用' } }
  }
  ctx.provide(toolServiceName('retrieval'), retrieval)
  ctx.provide(SOUL_MAINTENANCE_SERVICE, maintenance)
  const status = (id: string, agent: Agent) => {
    const dir = source(id, agent), ledger = readSoulLedgerProjection(dir), state = readSoulState(dir, agent.session.id, sessionOwner())
    return { clock: new Date().toISOString(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      sessionId: agent.session.id, revision: state.revision, mark: state.mark && soulPermissions(agent, id).memory !== 'none' ? { ...state.mark } : null, activityAt: activityOf(agent),
      ledger: { total: ledger.total, open: ledger.open, pendingReview: ledger.pendingReview, initialized: ledger.initialized, pendingVersion: ledger.pendingVersion },
      index: { ...retrieval.status(agent, id) }, pressure: pressure(dir, agent),
      renderedAt: rendered.get(keyOf(id, agent))?.at ?? null, deliveredAt: delivered.get(keyOf(id, agent)) ?? null }
  }
  const confirmedLearning = (dir: string, agent: Agent) => {
    const owner = knowledge?.()
    if (!owner || owner.bindingState(dir) !== 'bound') return []
    try { return owner.confirmedLearning(dir, agent.session.id) }
    catch { reportUnavailable(agent, basename(dir)); return [] }
  }
  const readValue = (id: string, key: string, agent: Agent, signal?: AbortSignal): string | undefined => {
    const dir = source(id, agent, signal)
    if (!readModuleVariables(dir).enabled) return undefined
    if (key === 'session.id') return agent.session.id
    if (key === 'session.audience') return (agent.session.header.delegationDepth ?? 0) > 0 ? 'subagent' : 'main'
    if (key === 'clock.iso') return new Date().toISOString()
    if (key === 'clock.timeZone') return Intl.DateTimeFormat().resolvedOptions().timeZone
    if (key.startsWith('soul.')) {
      if (key === 'soul.learning') return localLedgerAllowed(dir) ? undefined : confirmedLearning(dir, agent).map(row => row.text).join('\n')
      if (!localLedgerAllowed(dir) || soulPermissions(agent, id).memory !== 'global') return undefined
      if (key === 'soul.mark' || key === 'soul.markAt') {
        const mark = readSoulState(dir, agent.session.id, sessionOwner()).mark
        return key === 'soul.mark' ? mark?.text : mark?.recordedAt
      }
      const ledger = readSoulLedgerProjection(dir)
      if (key === 'soul.open') return String(ledger.open)
      if (key === 'soul.pendingReview') return String(ledger.pendingReview)
      if (key === 'soul.total') return String(ledger.total)
      if (key === 'soul.lead') return ledger.lead?.['概要']
      if (key === 'soul.leadSessionId') return ledger.lead?.by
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
    return evaluateTemplate(sourceText, { module: snapshot.module, global: snapshot.global, sessionVariables: visibleSessionVariables(session.variables, id, agent),
      session: agent.session, readOnly: true, sourceId: `${id}:self`, readRuntime: key => readValue(id, key, agent, signal) }).text
  }
  const selfTemplate = (dir: string, id: string, agent: Agent, persona: string, signal?: AbortSignal) => (source: string) => {
    const skeleton = renderSkeleton(source, dir, id, agent, signal)
    return persona ? [skeleton, persona].filter(Boolean).join('\n\n') : skeleton
  }
  const hooks: SoulRuntimeHooks = {
    withMemory,
    detached(id, agent) {
      starting.get(agent)?.boundaries.delete(id)
      unavailable.get(agent)?.delete(id)
      assisted.detached(id, agent)
    },
    attached: (id: string, agent: Agent, boundary: number) => admit(id, agent, boundary + 1, true),
    readValue,
    reminder,
  }
  ctx.provide(SOUL_SELF_SERVICE, {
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
    admit: (id: string, agent: Agent, seq?: number) => admit(id, agent, seq),
    assertParticipating: source,
    renderChanges: (id: string, agent: Agent, signal?: AbortSignal, persona = '') => withMemory([id], agent, signal, () => {
      const dir = source(id, agent, signal), budget = readSelfBudget(dir)
      const audience = (agent.session.header.delegationDepth ?? 0) > 0 ? 'subagent' : 'main'
      const learning = confirmedLearning(dir, agent).map(row => ({ id: `learning:${row.id}`, text: `- ${row.text}` }))
      const facts: Array<{ id: string; text: string }> = []
      const state = readSoulState(dir, agent.session.id, sessionOwner())
      if (state.mark && soulPermissions(agent, id).memory !== 'none') facts.push({ id: 'mark:session', text: `- 显式状态：${state.mark.text}` })
      const water = pressure(dir, agent)
      if (water.state === 'known' && water.level !== 'normal') facts.push({ id: 'pressure:warning', text: `- 上下文水位：${water.guidance}` })
      const parts = deriveSoulSelfParts(dir, agent, budget, learning, facts, selfTemplate(dir, id, agent, persona, signal))
      const proposal = proposeSoulDelivery(parts, acceptedDelivery(agent, id, audience), agent.session.id, audience, budget, water.state === 'known')
      if (!proposal) return null
      const { text } = proposal
      source(id, agent, signal)
      const key = keyOf(id, agent)
      if (rendered.size > 1024) rendered.delete(rendered.keys().next().value!)
      rendered.set(key, { at: new Date().toISOString(), candidates: [...(rendered.get(key)?.candidates ?? []), digest(text)].slice(-16), sessionId: agent.session.id })
      return proposal
    }),
    committed: (id: string, agent: Agent) => {
      source(id, agent)
      retrieval.invalidateModule(id)
      void maintenance.tick(id)
      return { state: maintenance.status(id).state === 'disabled' ? 'stale-maintenance-disabled' : 'refresh-pending' }
    },
    render: (id: string, agent: Agent, signal?: AbortSignal, persona = ''): Promise<string> => {
      const dir = source(id, agent, signal), budget = readSelfBudget(dir)
      return withMemory([id], agent, signal, () => {
        if (source(id, agent, signal) !== dir) throw new Error('SELF来源发生变化')
        const state = readSoulState(dir, agent.session.id, sessionOwner())
        const water = pressure(dir, agent)
        const permissions = soulPermissions(agent, id)
        const assistedState = permissions.overview ? assisted.status(id, agent) : {}
        const learning = confirmedLearning(dir, agent).map(row => ({ text: `- ${row.text}`, protected: true }))
        const text = renderSoulSelf(dir, agent, signal, budget, undefined, [
          ...(permissions.memory === 'none' ? [] : [`- 显式状态：${state.mark?.text ?? '尚未标记'}；标记时刻：${state.mark?.recordedAt ?? '无'}`]),
          ...(typeof assistedState.notice === 'string' ? [`- 整理提示：${assistedState.notice}`] : []),
          ...(water.state === 'disabled' ? [] : [water.state === 'known'
            ? `- 上下文水位：${water.guidance}。此为提示，不自动压缩。`
            : `- 上下文水位：未知；${water.reason}`]),
        ], selfTemplate(dir, id, agent, persona, signal), learning)
        source(id, agent, signal)
        if (rendered.size > 1024) rendered.delete(rendered.keys().next().value!)
        const key = keyOf(id, agent), candidates = [...(rendered.get(key)?.candidates ?? []), digest(text)].slice(-16)
        rendered.set(key, { at: new Date().toISOString(), candidates, sessionId: agent.session.id })
        return text
      })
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
      const refs = await withMemory([...missing.keys()], agent, signal, () => {
        const owner = knowledge?.()
        if (!owner) return []
        const result: string[] = []
        for (const [id, rows] of missing) {
          const ids = owner.pendingEntryIds(source(id, agent), session.id, new Set(rows.map(row => row.entryId)))
          for (const entryId of ids) {
            result.push(`${id} / ${entryId}`)
            if (result.length === 2) return result
          }
        }
        return result
      })
      if (!refs.length || signal.aborted || !active || turns.get(session) !== turn) return decision
      const text = `【Soul 写账回执】待整理引用（模块 / entryId）\n${refs.join('\n')}\n后续写账请保留 reference.entryId，获准整理时按模块填入 refs。`
      const notice = pluginMessage(noticePlugin, text, 'Soul 待整理记录')
      notice.source = { ...notice.source, kind: noticeKind, plugin: noticePlugin }
      return { ...decision, messages: [...decision.messages, notice] }
    } catch {
      if (!signal.aborted && active) ctx.logger?.warn?.('无法核验 Soul 待整理记录，已跳过本次提醒。')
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
    const agents = ctx.get('agents') as { get(id: string): Agent | undefined } | undefined
    const agent = agents?.get(session.id)
    const idleTurn = event.type === 'turn/end' && turn?.messageId && agent && session.header.origin !== 'subagent'
      && !session.header.delegationDepth && ['completed', 'no-visible-output'].includes(event.data.reason?.kind ?? '')
      ? assisted.untilNextInput(agent) : undefined
    if (agent && ['user/message', 'assistant/message', 'tool/call', 'tool/result', 'command/run', 'command/done', 'turn/end'].includes(event.type)) for (const id of moduleIds(agent.id)) {
      void admit(id, agent, event.seq).then(async () => {
        if (!idleTurn || idleTurn.aborted || !turn?.messageId) return
        const dispatch = auxiliaryDispatch(agent, id, SOUL_ORGANIZE_TASK)
        if (!dispatch || !soulPermissions(agent, id).assist) return
        const dir = source(id, agent)
        if (knowledge?.()?.continuityEnabled(dir) && readModuleFacts(dir).effectiveConfigs?.['soul-maintenance']?.enabled === true) {
          await assisted.request(id, agent, {
            messageId: turn.messageId, signal: AbortSignal.any([idleTurn, dispatch.signal]), inputTarget: dispatch.inputTarget,
          })
        }
      }).catch(error => ctx.logger?.warn?.(`Soul来源登记或整理失败：${String(error)}`))
    }
    if (event.type !== 'user/message') return
    const observed = eventMessage(event)?.source
    const changeSource = deliverySource(observed)
    if (changeSource) {
      if (changeSource.sessionId !== session.id || !session.surface.nodes.includes(event.seq)) return
      const message = session.deriveEventMessage(event), text = messageText(message)
      const key = JSON.stringify([changeSource.moduleId, session.id])
      if (deliverySource(message?.source)?.soulDelivery.digest === changeSource.soulDelivery.digest
        && text !== undefined && rendered.get(key)?.candidates.includes(digest(text))) recordDelivery(key, event.time)
      return
    }
    if (observed?.kind !== 'runtime-context' || observed.form !== 'snapshot' || !session.surface.nodes.includes(event.seq)) return
    for (const [key, candidate] of rendered) if (candidate.sessionId === session.id
      && observed.sections?.some(section => typeof section.text === 'string' && candidate.candidates.includes(digest(section.text)))) {
      recordDelivery(key, event.time)
    }
  }))
  ctx.effect(() => {
    const agents = ctx.get('agents') as { list(): Agent[] } | undefined
    for (const agent of agents?.list() ?? []) for (const id of moduleIds(agent.id)) {
      void admit(id, agent).catch(error => ctx.logger?.warn?.(`Soul恢复对账失败：${String(error)}`))
    }
    return () => {}
  })
  ctx.effect(() => () => { active = false; assisted.dispose(); maintenance.dispose(); budgets.clear(); rendered.clear(); delivered.clear() })
  const observe = (exec: ToolExecution, id: string) => {
    if (!exec.agent) throw new Error('Soul状态缺少实际Agent')
    return status(id, exec.agent)
  }
  return { status: observe, check: async (exec, id, includeUpgrade) => {
    if (!exec.agent) throw new Error('Soul状态缺少实际Agent')
    const agent = exec.agent, dir = source(id, agent), key = keyOf(id, agent)
    if (includeUpgrade && !localLedgerAllowed(dir)) throw new Error('模块已有受控记忆，模型不能展开完整升级正文；请使用用户升级入口')
    const diagnostics = readSoulDiagnostics(dir, { index: retrieval.status(agent, id),
      selfRenderedAt: rendered.get(key)?.at, selfDeliveredAt: delivered.get(key),
      maintenance: maintenance.status(id, localLedgerAllowed(dir) ? undefined : agent), recovery: recoveryObservationOf(agent) })
    const sessionId = agent.session.id
    const upgrade = includeUpgrade ? await readSoulUpgradePreview(dir) : { status: 'not-applicable' as const }
    if (includeUpgrade && !localLedgerAllowed(dir)) throw new Error('知识来源授权已变化，不能返回升级正文')
    if (source(id, agent, exec.signal) !== dir || agent.session.id !== sessionId) throw new Error('Soul诊断来源或会话已变化')
    return { ...diagnostics, checks: diagnostics.checks.map(check => ({ ...check })),
      upgrade: upgrade.status === 'not-applicable' ? { status: includeUpgrade ? upgrade.status : 'not-requested', expectedRevision: null, conflicts: [], candidate: null, files: [], apply: null } : { status: upgrade.status, expectedRevision: upgrade.expectedRevision, conflicts: upgrade.conflicts,
        candidate: upgrade.candidate, files: upgrade.files.map(file => ({ ...file })), apply: upgrade.apply } }
  } }
}
