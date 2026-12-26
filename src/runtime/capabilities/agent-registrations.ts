import { failureReason } from '../../host/module-write.ts'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { delegateDependencyLookup, type VisibilityObserver } from '../../engine/tool-definition.ts'
import { toolScopeReady } from '../../engine/tool-scope.ts'
import { registrationChanges } from '../../engine/execution/registration-changes.ts'
import type { CapabilityStatus } from '../../shared/bridge-contract.ts'
import { capabilityDefinition } from '../../shared/capabilities/catalog.ts'
import type { createModuleInitialization } from '../publication/observe-initialization.ts'
import { isCapabilityDisabled, type CapabilityMount, type CapabilityState } from './prepare-providers.ts'
import type { PreparedAssembly } from './prepare-module.ts'
import { sameProvider, type Registration } from './plan-registrations.ts'
import { visibleTools } from './official-provider.ts'

interface ActiveRegistration extends Registration {
  fiber: Fiber
  stopObserving(): void
  ready: boolean
  state: CapabilityState
  detail?: string
  failed?: unknown
}

interface RegistrationOptions {
  agent: Agent
  scope: Context
  initialization: ReturnType<typeof createModuleInitialization>
  recoveryState: CapabilityMount['recoveryState']
  isActive(): boolean
  onReady(): void
  onFailure(owners: PreparedAssembly[], error: unknown): void
}

export function createAgentRegistrations(options: RegistrationOptions) {
  const { agent, scope, initialization, recoveryState } = options
  const active = new Map<string, ActiveRegistration>()
  const observers = new Set<VisibilityObserver>()
  const registeredTools = new Map<CapabilityMount['report'], readonly string[]>()
  let toolsChanged = false
  let stopWatching: (() => void) | undefined
  let refreshing = false
  let visibilityChanged = false
  const refreshVisibility = () => {
    if (!observers.size && !toolsChanged) return
    const tools = scope.get('tools')
    const snapshot = tools && visibleTools(tools, agent)
    let lookup: ReturnType<typeof delegateDependencyLookup> | undefined
    const missing = (name: string) => (lookup ??= delegateDependencyLookup(snapshot?.visible ?? []))(name)
    refreshing = true
    visibilityChanged = false
    try {
      for (const refresh of observers) refresh(snapshot, missing)
      if (toolsChanged) {
        for (const [report, names] of registeredTools) {
          if (!toolScopeReady(snapshot, report, '已注册工具')) continue
          const absent = names.find(name => missing(name) !== undefined)
          if (absent) report('waiting', '当前 Agent 无法访问工具 ' + absent)
          else report('mounted')
        }
        toolsChanged = false
      }
    } finally { refreshing = false }
    if (visibilityChanged) options.onReady()
  }
  const release = async (key: string, registration: ActiveRegistration) => {
    active.delete(key)
    registration.stopObserving()
    await registration.fiber.dispose()
  }
  const register = async (key: string, request: Registration) => {
    const { owners, capability } = request
    const source = owners[0]!
    const status: { state?: CapabilityState; detail?: string } = {}
    let slot: ActiveRegistration | undefined
    const report: CapabilityMount['report'] = (state, detail) => {
      if (slot === undefined) { status.state = state; status.detail = detail; return }
      if (active.get(key) !== slot || slot.state === state && slot.detail === detail) return
      slot.state = state
      slot.detail = detail
      if (!slot.ready) return
      if (refreshing) visibilityChanged = true
      else options.onReady()
    }
    const fiber = scope.plugin({
      name: 'prompt-tool:' + capability.use,
      inject: capability.services,
      async apply(child) {
        let observesVisibility = false
        const disposer = await capability.apply(child, structuredClone(capability.config), {
          agent, sourceModuleId: source.moduleId, sourceModuleDir: source.directory, recoveryState, report,
          observeVisibility(refresh) {
            observesVisibility = true
            child.effect(() => {
              observers.add(refresh)
              return () => { observers.delete(refresh) }
            })
          },
        })
        if (typeof disposer === 'function') child.effect(() => disposer as () => void, capability.use)
        if (!options.isActive() || observesVisibility || !capability.tools.length || capabilityDefinition(capability.use).package) return
        child.effect(() => {
          stopWatching ??= scope.on('tools/change', () => { toolsChanged = true }, { global: true })
          registeredTools.set(report, capability.tools)
          toolsChanged = true
          return () => {
            if (slot) slot.ready = false
            registeredTools.delete(report)
            if (registeredTools.size) return
            stopWatching?.()
            stopWatching = undefined
            toolsChanged = false
          }
        })
      },
    })
    const current: ActiveRegistration = {
      ...request, fiber, ready: false, stopObserving: () => {},
      state: status.state ?? 'mounted', detail: status.detail,
    }
    slot = current
    active.set(key, current)
    current.stopObserving = initialization.observe(fiber, {
      ready() {
        if (active.get(key) !== current) return
        current.ready = true
        options.onReady()
      },
      failed(error) {
        if (active.get(key) !== current) return
        current.failed = error
        current.state = 'unavailable'
        options.onFailure(current.owners, error)
      },
    })
    try {
      await fiber
      await initialization.settled([fiber])
      if (current.failed !== undefined) throw current.failed
    } catch (error) {
      await release(key, current)
      const sourceModuleIds = owners.map(item => item.moduleId)
      const reason = failureReason(error)
      throw Object.assign(new Error(`模块 ${sourceModuleIds.join('、')} 的 ${capability.use} 挂载失败：${reason}`, { cause: error }), { sourceModuleIds })
    }
  }
  return {
    refreshVisibility,
    async replace(desired: ReadonlyMap<string, Registration>) {
      const delta = registrationChanges(active, desired, (current, next) =>
        current.failed === undefined && sameProvider(current.capability, next.capability))
      for (const [key, slot] of [...delta.removed].reverse()) await release(key, slot)
      for (const [key, slot] of delta.retained) slot.owners = desired.get(key)!.owners
      for (const [key, request] of delta.additions) {
        if (!options.isActive()) return
        await register(key, request)
      }
      if (options.isActive()) refreshVisibility()
    },
    ready(source: PreparedAssembly, refresh = true) {
      if (refresh) refreshVisibility()
      for (const slot of active.values()) {
        if (!slot.owners.includes(source)) continue
        if (!slot.ready && slot.failed === undefined && slot.capability.use === 'plugin.skill-search' && !scope.get('skills')) continue
        if (!slot.ready || slot.failed !== undefined || !['mounted', 'inherited', 'disabled'].includes(slot.state)) return false
      }
      return true
    },
    describe(source: PreparedAssembly): CapabilityStatus[] {
      refreshVisibility()
      const common = { agentId: agent.id, source: source.moduleId }
      const result: CapabilityStatus[] = []
      for (const slot of active.values()) {
        if (!slot.owners.includes(source)) continue
        result.push({ ...common, use: slot.capability.use, state: slot.ready ? slot.state : 'waiting',
          tools: slot.capability.tools, detail: slot.detail })
      }
      for (const row of source.modules) if (isCapabilityDisabled(row)) {
        result.push({ ...common, use: row.use, state: 'disabled', tools: row.tools, detail: row.disabledReason })
      }
      return result
    },
    async dispose() {
      for (const [key, slot] of [...active].reverse()) await release(key, slot)
    },
  }
}
