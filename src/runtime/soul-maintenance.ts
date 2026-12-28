import { failureReason as errorMessage } from '../host/module-write.ts'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { waitForAgentIdle } from './agent-idle.ts'
import { pluginMessage } from '../engine/layers.ts'
import { readSoulSelfSnapshot, refreshSoulSelf } from '../host/soul-self.ts'
import type { SoulIndexStatus } from '../host/soul-self.ts'
import { createPushSessionActivityProducer } from './session-activities.ts'
import type { SessionActivityProducerItem } from './session-activities.ts'

interface SoulMaintenanceConfig { enabled: boolean; intervalMs: number; wake: boolean; audience: 'all' | 'main' | 'subagent'; budgetBytes: number; pressureThresholds?: readonly number[] }
interface Mount { agent: Agent; sourceModuleId: string; sourceModuleDir: string }
type Member = Mount & Run & { config: SoulMaintenanceConfig }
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
interface Run {
  state: MaintenanceState
  error?: string
  observedAt?: string
  cycle?: Cycle
}
interface State extends Run {
  members: Set<Member>
  timer?: ReturnType<typeof setTimeout>
}

const FAILURE_REASONS = {
  idle: '等待会话空闲失败',
  evidence: '维护所需的来源授权不可用',
  snapshot: '读取 SELF 快照失败',
  index: '检索索引刷新失败',
  self: 'SELF 快照刷新失败',
  wake: '发送维护提醒失败',
}

function failureReason(stage: keyof typeof FAILURE_REASONS, message: string): string {
  if (stage === 'index' && message === '检索模块未授权') return '检索索引刷新失败：检索模块未授权'
  if (stage === 'self') {
    if (message === 'SELF 超预算，需精简骨架；旧快照保留') return 'SELF 超出预算，已保留原快照'
    if (message === 'SELF 快照版本冲突' || message === 'SELF 来源版本冲突') return 'SELF 版本冲突，已保留原快照'
  }
  return FAILURE_REASONS[stage]
}

export function createSoulMaintenanceProvider(ctx: Context, options: {
  refreshRetrieval: (agent: Agent, moduleId: string, signal: AbortSignal) => Promise<SoulIndexStatus>
  bound: (directory: string) => boolean
  withMemory: <T>(moduleId: string, agent: Agent, signal: AbortSignal, callback: () => Promise<T>) => Promise<T>
}) {
  const states = new Map<string, State>()
  let disposed = false
  const title = 'Soul 维护与索引刷新'
  const activitySource = (id: string) => ({
    text: `${title} · ${id}`,
    navigate: { kind: 'workbench', moduleId: id },
  } as const)
  const activities = createPushSessionActivityProducer({
    id: 'soul-maintenance',
    label: title,
    stop(sessionId, itemId) {
      const item = activities.producer.list(sessionId).find(item => item.id === itemId)
      const id = item?.navigate?.moduleId
      if (id === undefined || !item?.stoppable) return false
      const group = states.get(id)
      const state = group?.cycle?.id === itemId ? group : group && [...group.members].find(member => member.cycle?.id === itemId)
      const cycle = state?.cycle
      if (!state || cycle?.id !== itemId || cycle.owner.agent.session.id !== sessionId || cycle.signal.aborted
        || state.state !== 'waiting' && state.state !== 'running') return false
      cycle.controller.abort()
      return true
    },
  })

  const publish = (
    id: string, state: Run, cycle: Cycle, status: SessionActivityProducerItem['status'],
    phase: string, statusText: string, reason?: string,
  ): void => {
    if (state.cycle !== cycle || !states.get(id)?.members.has(cycle.owner)) return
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
    const ownsCycle = state.cycle?.owner === member || !!member.cycle
    if (state.cycle?.owner === member) state.cycle.controller.abort()
    member.cycle?.controller.abort()
    if (!state.members.size && states.get(id) === state) {
      if (state.timer) clearTimeout(state.timer)
      states.delete(id)
    }
    const sessionId = member.agent.session.id
    if (!ownsCycle && [...state.members].some(current => current.agent.session.id === sessionId)) return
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
    const state = agent && group ? [...group.members].findLast(member => member.agent === agent) : group
    return state ? { state: state.state, observedAt: state.observedAt, ...(state.error ? { error: state.error } : {}) } : { state: 'disabled' }
  }
  const tick = (id: string, agent?: Agent): Promise<void> => {
    const group = states.get(id)
    const lifetime = ctx.fiber.signal
    if (!group || lifetime.aborted) return Promise.resolve()
    const owner = [...group.members].findLast(member => !agent || member.agent === agent)
    if (!owner) return Promise.resolve()
    // 受控索引属于写入的 Agent；未绑定模块仍共享一个定时维护周期。
    const state = agent ? owner : group
    if (state.cycle) return state.cycle.work
    if (group.timer) clearTimeout(group.timer)
    group.timer = undefined
    const controller = new AbortController()
    const ownsCycle = (): boolean => states.get(id) === group && group.members.has(owner)
    const valid = (): boolean => !cycle.signal.aborted && ownsCycle()
    const work = ctx.fiber.task<void>(async () => {
      await Promise.resolve()
      let stage: keyof typeof FAILURE_REASONS = 'idle'
      try {
        const run = () => {
          if (!valid()) return Promise.resolve()
          try {
            return owner.agent.runMaintenance(async activitySignal => {
              cycle.signal = AbortSignal.any([cycle.signal, activitySignal])
              if (!valid()) return
              state.state = 'running'
              stage = 'snapshot'
              const controlled = options.bound(owner.sourceModuleDir)
              const revision = controlled ? null : readSoulSelfSnapshot(owner.sourceModuleDir).revision
              stage = 'index'
              publish(id, state, cycle, 'running', 'indexing', '正在刷新检索索引')
              if (!valid()) return
              const index = await options.refreshRetrieval(owner.agent, id, cycle.signal)
              if (!valid()) return
              if (controlled) { state.state = 'ready'; return }
              stage = 'self'
              publish(id, state, cycle, 'running', 'refreshing', '正在刷新 SELF')
              if (!valid()) return
              refreshSoulSelf(owner.sourceModuleDir, index, { expectedRevision: revision, signal: cycle.signal, budgetBytes: owner.config.budgetBytes })
              state.state = 'ready'
            })
          } catch (error) {
            // DSH 在获取授权期间有新工作进入 Agent 时同步拒绝维护。
            if (!(error instanceof Error) || error.message !== 'agent "' + owner.agent.id + '" already has active work') throw error
            return Promise.resolve()
          }
        }
        // 同轮辅助发布可能先占用会话。受控写账没有定时周期，须释放授权后再等空闲。
        do {
          stage = 'idle'
          await waitForAgentIdle(owner.agent, cycle.signal)
          if (!valid()) return
          stage = 'evidence'
          await options.withMemory(id, owner.agent, cycle.signal, run)
        } while (agent && state.state === 'waiting' && valid())
        if (!ownsCycle()) return
        if (state.state === 'waiting' && valid()) {
          publish(id, state, cycle, 'inactive', 'deferred', '会话有新工作，等待下次维护周期')
          return
        }
        if (state.state !== 'ready') return
        state.observedAt = new Date().toISOString()
        stage = 'wake'
        if (!agent && owner.config.wake && valid()) owner.agent.followup(pluginMessage('soul-maintenance', '书房索引与 SELF 已维护。请核对当前未结事项；无需重复写入已有事实。', '书房维护心跳'))
        publish(id, state, cycle, 'done', 'done', '维护完成')
      } catch (error) {
        if (valid()) {
          state.state = 'failed'
          state.error = failureReason(stage, errorMessage(error))
          publish(id, state, cycle, 'failed', 'failed', '维护失败', state.error)
        }
      } finally {
        if (cycle.signal.aborted && state.state !== 'ready') {
          state.state = 'cancelled'
          publish(id, state, cycle, 'canceled', 'canceled', '维护已取消')
        }
        state.cycle = undefined
        if (!agent && !lifetime.aborted && states.get(id) === group && group.members.size) {
          const current = [...group.members].at(-1)!
          if (current !== owner && !group.members.has(owner)) void tick(id)
          else if (!options.bound(current.sourceModuleDir)) {
            group.timer = setTimeout(() => {
              group.timer = undefined
              if (!lifetime.aborted && !options.bound(current.sourceModuleDir)) void tick(id)
            }, current.config.intervalMs)
            group.timer.unref()
          }
        }
      }
    })
    const cycle: Cycle = { id: randomUUID(), owner, startedAt: Date.now(), startedMs: performance.now(), controller, signal: AbortSignal.any([controller.signal, lifetime]), work }
    state.cycle = cycle
    state.state = 'waiting'
    delete state.error
    delete state.observedAt
    publish(id, state, cycle, 'waiting', 'waiting', '等待会话空闲')
    return work
  }
  const mount = (_ctx: Context, config: SoulMaintenanceConfig, source: Mount): (() => void) => {
    const audience = (source.agent.session.header.delegationDepth ?? 0) > 0 ? 'subagent' : 'main'
    if (disposed || !config.enabled || config.audience !== 'all' && config.audience !== audience) return () => {}
    if (!Number.isSafeInteger(config.intervalMs) || config.intervalMs < 1000 || config.intervalMs > 2147483647) throw new Error('心跳间隔必须为 1000–2147483647ms')
    const id = source.sourceModuleId
    let state = states.get(id)
    if (!state) { state = { members: new Set(), state: 'idle' }; states.set(id, state) }
    if ([...state.members].some(member => member.sourceModuleDir !== source.sourceModuleDir)) throw new Error('心跳模块目录身份冲突')
    const member: Member = { ...source, config, state: 'idle' }
    state.members.add(member)
    if (options.bound(member.sourceModuleDir)) {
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
    } else if (!state.cycle && !state.timer) void tick(id)
    return () => remove(id, state, member)
  }
  return { mount, tick, status, producer: activities.producer, dispose: (): void => {
    if (disposed) return
    disposed = true
    offAgentDisposed()
    const sessions = new Set<string>()
    for (const state of states.values()) {
      state.cycle?.controller.abort()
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
