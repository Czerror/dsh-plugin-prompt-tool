import { failureReason as errorMessage } from '../host/module-write.ts'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { tryRunMaintenance, waitForAgentIdle } from './agent-idle.ts'
import { pluginMessage } from '../engine/layers.ts'
import { isDelegated } from '../engine/shared.ts'
import { configContract, name } from '../engine/memory-maintenance.ts'
import type { ModuleFacts } from '../shared/capabilities/module-configuration.ts'
import { readMemoryContextSnapshot, refreshMemoryContext } from '../host/memory-context.ts'
import type { MemoryIndexStatus } from '../host/memory-context.ts'
import { createPushSessionActivityProducer } from './session-activities.ts'
import type { SessionActivityProducerItem } from './session-activities.ts'

type MemoryMaintenanceConfig = ReturnType<typeof configContract.parse>

export function maintenanceConfig(facts: ModuleFacts, agent: Agent) {
  const config = isDelegated(agent.session) ? facts.subagentConfigs?.[name] : undefined
  return configContract.parse(config ?? facts.effectiveConfigs?.[name] ?? {}, name)
}

interface Mount { agent: Agent; moduleId: string; sourceModuleDir: string }
type MaintenanceState = 'idle' | 'waiting' | 'running' | 'ready' | 'cancelled' | 'failed'
interface Cycle {
  readonly id: string
  readonly owner: Member
  readonly startedAt: number
  readonly startedMs: number
  readonly controller: AbortController
  readonly work: Promise<void>
  signal: AbortSignal
}
interface Member extends Mount {
  config: MemoryMaintenanceConfig
  state: MaintenanceState
  error?: string
  observedAt?: string
  cycle?: Cycle
}
interface State {
  scheduled?: Member
  publishedRevision?: string
  members: Set<Member>
  timer?: ReturnType<typeof setTimeout>
}

const FAILURE_REASONS = {
  idle: '等待会话空闲失败',
  snapshot: '读取记忆上下文快照失败',
  index: '检索索引刷新失败',
  overview: '记忆上下文快照刷新失败',
  wake: '发送维护提醒失败',
}

function failureReason(stage: keyof typeof FAILURE_REASONS, message: string): string {
  if (stage === 'overview') {
    if (message === '记忆上下文超预算，已保留原快照') return '记忆上下文超出预算，已保留原快照'
    if (message === '记忆上下文快照版本冲突' || message === '记忆上下文来源版本冲突') return '记忆上下文版本冲突，已保留原快照'
  }
  return FAILURE_REASONS[stage]
}

export function createMemoryMaintenanceProvider(ctx: Context, options: {
  onInterval?: (agent: Agent, id: string, signal: AbortSignal) => Promise<void>
  refreshRetrieval: (agent: Agent, moduleId: string, signal: AbortSignal) => Promise<MemoryIndexStatus>
}) {
  const states = new Map<string, State>()
  let disposed = false
  const title = '记忆维护与索引刷新'
  const activitySource = (id: string) => ({
    text: `${title} · ${id}`,
    navigate: { kind: 'workbench', moduleId: id },
  } as const)
  const activities = createPushSessionActivityProducer({
    id: 'memory-maintenance',
    label: title,
    stop(sessionId, itemId) {
      const item = activities.producer.list(sessionId).find(item => item.id === itemId)
      const id = item?.navigate?.moduleId
      if (id === undefined || !item?.stoppable) return false
      const group = states.get(id)
      const state = group && [...group.members].find(member => member.cycle?.id === itemId)
      const cycle = state?.cycle
      if (!state || cycle?.id !== itemId || cycle.owner.agent.session.id !== sessionId || cycle.signal.aborted
        || state.state !== 'waiting' && state.state !== 'running') return false
      cycle.controller.abort()
      return true
    },
  })

  const publish = (
    id: string, cycle: Cycle, status: SessionActivityProducerItem['status'],
    phase: string, statusText: string, reason?: string,
  ): void => {
    if (cycle.owner.cycle !== cycle || !states.get(id)?.members.has(cycle.owner)) return
    const sessionId = cycle.owner.agent.session.id
    const items = activities.producer.list(sessionId).filter(item => item.navigate?.moduleId !== id)
    const stoppable = status === 'waiting' || status === 'running'
    items.push({
      ...activitySource(id),
      id: cycle.id, state: phase,
      status,
      time: cycle.startedAt,
      ...(stoppable ? { stoppable: true } : {}),
      details: {
        statusText,
        ...(reason ? { description: [reason] } : {}),
        ...(stoppable ? {} : { usage: { durationMs: Math.round(performance.now() - cycle.startedMs) } }),
      },
    })
    activities.set(sessionId, items)
  }

  const remove = (id: string, state: State, member: Member): void => {
    if (!state.members.delete(member)) return
    member.cycle?.controller.abort()
    if (!state.members.size && states.get(id) === state) {
      if (state.timer) clearTimeout(state.timer)
      states.delete(id)
    }
    const sessionId = member.agent.session.id
    if (!member.cycle && [...state.members].some(current => current.agent.session.id === sessionId)) return
    const previous = activities.producer.list(sessionId)
    const next = previous.filter(item => item.navigate?.moduleId !== id)
    if (next.length === 0) activities.clear(sessionId)
    else if (next.length !== previous.length) activities.set(sessionId, next)
  }

  const offAgentDisposed = ctx.on('agent/disposed', ({ agent }) => {
    for (const [id, state] of states) {
      for (const member of state.members) {
        if (member.agent === agent) remove(id, state, member)
      }
    }
  }, { global: true })

  const status = (id: string, agent?: Agent) => {
    const group = states.get(id)
    const state = agent ? group && [...group.members].findLast(member => member.agent === agent)
      : group?.scheduled ?? (group && [...group.members].at(-1))
    return state ? { state: state.state, observedAt: state.observedAt, ...(state.error ? { error: state.error } : {}) } : { state: 'disabled' }
  }
  const tick = (id: string, agent?: Agent, interval = true): Promise<void> => {
    const group = states.get(id)
    const lifetime = ctx.fiber.signal
    if (!group || lifetime.aborted) return Promise.resolve()
    const owner = [...group.members].findLast(member => !agent || member.agent === agent)
    if (!owner) return Promise.resolve()
    if (!agent && group.scheduled?.cycle) return group.scheduled.cycle.work
    if (!agent) {
      if (group.timer) clearTimeout(group.timer)
      group.timer = undefined
      group.scheduled = owner
    }
    if (owner.cycle) return owner.cycle.work
    const controller = new AbortController()
    const ownsCycle = (): boolean => states.get(id) === group && group.members.has(owner)
    const valid = (): boolean => !cycle.signal.aborted && ownsCycle()
    const work = ctx.fiber.task<void>(async () => {
      await Promise.resolve()
      let stage: keyof typeof FAILURE_REASONS = 'idle'
      try {
        // 同轮辅助发布可能先占用会话，按需刷新需再次等待空闲。
        do {
          stage = 'idle'
          await waitForAgentIdle(owner.agent, cycle.signal)
          if (!valid()) return
          await tryRunMaintenance(owner.agent, async activitySignal => {
            cycle.signal = AbortSignal.any([cycle.signal, activitySignal])
            if (!valid()) return
            owner.state = 'running'
            stage = 'snapshot'
            const previous = group.publishedRevision
            const revision = readMemoryContextSnapshot(owner.sourceModuleDir).revision
            stage = 'index'
            publish(id, cycle, 'running', 'indexing', '正在刷新检索索引')
            if (!valid()) return
            const index = await options.refreshRetrieval(owner.agent, id, cycle.signal)
            if (!valid()) return
            stage = 'overview'
            publish(id, cycle, 'running', 'refreshing', '正在刷新记忆上下文')
            if (!valid()) return
            // 同模块的其他会话可能已完成维护。只接续本组发布的版本，外部改动仍触发冲突。
            const expectedRevision = group.publishedRevision && group.publishedRevision !== previous ? group.publishedRevision : revision
            group.publishedRevision = refreshMemoryContext(owner.sourceModuleDir, index, {
              expectedRevision, signal: cycle.signal, budgetBytes: owner.config.budgetBytes,
            }).revision
            owner.state = 'ready'
          })
        } while (agent && owner.state === 'waiting' && valid())
        if (!ownsCycle()) return
        if (owner.state === 'waiting' && valid()) {
          owner.state = 'idle'
          publish(id, cycle, 'inactive', 'deferred', '会话有新工作，等待下次维护周期')
          return
        }
        if (owner.state !== 'ready') return
        owner.observedAt = new Date().toISOString()
        if (!valid()) return
        stage = 'wake'
        if (!agent && owner.config.wake && valid()) owner.agent.followup(pluginMessage('memory-maintenance', '记忆索引与快照已更新。', '记忆维护心跳'))
        publish(id, cycle, 'done', 'done', '维护完成')
        if (!agent && interval && valid()) await options.onInterval?.(owner.agent, id, cycle.signal)
      } catch (error) {
        if (valid()) {
          owner.state = 'failed'
          owner.error = failureReason(stage, errorMessage(error))
          publish(id, cycle, 'failed', 'failed', '维护失败', owner.error)
        }
      } finally {
        if (cycle.signal.aborted && owner.state !== 'ready') {
          owner.state = 'cancelled'
          publish(id, cycle, 'canceled', 'canceled', '维护已取消')
        }
        owner.cycle = undefined
        if (group.scheduled === owner && !lifetime.aborted && states.get(id) === group && group.members.size) {
          group.scheduled = undefined
          const current = [...group.members].at(-1)!
          if (current !== owner && !group.members.has(owner)) void tick(id, undefined, false)
          else {
            group.timer = setTimeout(() => {
              group.timer = undefined
              if (!lifetime.aborted) void tick(id)
            }, current.config.intervalMs)
            group.timer.unref()
          }
        }
      }
    })
    const cycle: Cycle = { id: randomUUID(), owner, startedAt: Date.now(), startedMs: performance.now(), controller, signal: AbortSignal.any([controller.signal, lifetime]), work }
    owner.cycle = cycle
    owner.state = 'waiting'
    delete owner.error
    delete owner.observedAt
    publish(id, cycle, 'waiting', 'waiting', '等待会话空闲')
    return work
  }
  const mount = (_ctx: Context, config: MemoryMaintenanceConfig, source: Mount): (() => void) => {
    const audience = isDelegated(source.agent.session) ? 'subagent' : 'main'
    if (disposed || !config.enabled || config.audience !== 'all' && config.audience !== audience) return () => {}
    const id = source.moduleId
    let state = states.get(id)
    if (!state) { state = { members: new Set() }; states.set(id, state) }
    if ([...state.members].some(member => member.sourceModuleDir !== source.sourceModuleDir)) throw new Error('心跳模块目录身份冲突')
    const member: Member = { ...source, config, state: 'idle' }
    state.members.add(member)
    if (!state.scheduled && !state.timer) void tick(id, undefined, false)
    else {
      const sessionId = member.agent.session.id
      const items = activities.producer.list(sessionId)
      if (!items.some(item => item.navigate?.moduleId === id)) {
        activities.set(sessionId, [...items, {
          ...activitySource(id),
          id: `idle-${id}`, state: 'idle',
          status: 'inactive',
          details: { statusText: '空闲，按需维护' },
        }])
      }
    }
    return () => remove(id, state, member)
  }
  return { mount, tick, status, producer: activities.producer, dispose: (): void => {
    if (disposed) return
    disposed = true
    offAgentDisposed()
    const sessions = new Set<string>()
    for (const state of states.values()) {
      if (state.timer) clearTimeout(state.timer)
      for (const member of state.members) {
        member.cycle?.controller.abort()
        sessions.add(member.agent.session.id)
      }
      state.members.clear()
    }
    states.clear()
    for (const sessionId of sessions) activities.clear(sessionId)
    activities.dispose()
  } }
}
