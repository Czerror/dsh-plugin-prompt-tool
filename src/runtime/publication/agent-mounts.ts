import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import type { AgentAssemblyOptions } from '../agent-assembly.ts'
import type { RuleDiagnosticsLedger } from '../rule-diagnostics.ts'
import { createRuleRuntime } from '../../engine/rule-runtime.ts'
import { RULE_ACTIVITIES, activityRuntimeValue, type RuleActivities } from '../../engine/session-activity.ts'
import { ensureProgramRoot } from '../../engine/tool-registry-root.ts'
import { installToolStepAssembly } from '../../engine/tool-step-assembly.ts'
import { MANIFEST_CHECK_SERVICE, SOUL_SELF_SERVICE } from '../../engine/service-names.ts'
import { createTargetQueue } from '../../shared/target-queue.ts'
import { createGenerationRecoveryState } from '../../host/generation-recovery-state.ts'
import { createModuleVariableAdapter } from '../module-variable-adapter.ts'
import type { SoulRuntimeHooks } from '../soul-runtime.ts'
import { createAgentRegistrations } from '../capabilities/agent-registrations.ts'
import type { PreparedAssembly } from '../capabilities/prepare-module.ts'
import type { AgentPlan } from '../capabilities/check-composition.ts'
import { planRegistrations } from '../capabilities/plan-registrations.ts'
import { createModuleInitialization } from './observe-initialization.ts'
import { inheritedPersona } from './inherited-persona.ts'

interface PublicationHooks {
  isActive(agent: Agent): boolean
  accepted(agent: Agent, item: PreparedAssembly): void
  failed(agent: Agent, owners: PreparedAssembly[], error: unknown): void
  warn(error: unknown): void
  warnOnce(message: string): void
  ruleDiagnostics: RuleDiagnosticsLedger
}

interface SourceSnapshot {
  stamp: string
  content: ReadonlyMap<string, string>
  dependencies: ReadonlyMap<string, string>
}

export type MountedAgent = SourceSnapshot & {
  agent: Agent; fiber: { dispose(): Promise<void> | void }; rules: ReturnType<typeof createRuleRuntime>
  registrations: ReturnType<typeof createAgentRegistrations>
  prepared: PreparedAssembly[]; moduleIds: readonly string[]
  live: boolean; committed: boolean; mutating: boolean
}

export function mountRecoveryFailed(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'recoveryFailed' in error && error.recoveryFailed === true
}

export function createAgentMounts(ctx: Context, options: AgentAssemblyOptions, hooks: PublicationHooks) {
  const { warn, warnOnce, ruleDiagnostics } = hooks
  const isActive = (agent: Agent) => hooks.isActive(agent) && ctx.fiber.isLive && agent.ctx.fiber.isLive
  const persona = inheritedPersona(ctx, options.personaCapture, warn)
  const soul = () => ctx.get(SOUL_SELF_SERVICE) as SoulRuntimeHooks | undefined
  const updateParticipation = (agent: Agent, previous: readonly string[], next: readonly string[]) => {
    const service = soul()
    if (!service) return
    for (const id of previous) if (!next.includes(id)) service.detached(id, agent)
    const added = next.filter(id => !previous.includes(id))
    if (!added.length) return
    const boundary = typeof agent.session.readonlyView === 'function' ? agent.session.readonlyView().seq - 1
      : agent.session.snapshotEvents().reduce((max, event) => Math.max(max, event.seq), -1)
    for (const id of added) {
      void service.attached(id, agent, boundary).catch(error => warnOnce(`模块参与界线登记失败：${String(error)}`))
    }
  }
  const variableStore = createModuleVariableAdapter(options.moduleRoot, {
    sessionVariables: options.sessionVariables,
    runtimeValue: (id, key, agent, signal) => key.startsWith('activity.')
      ? activityRuntimeValue(ctx.get(RULE_ACTIVITIES) as RuleActivities | undefined, id, agent.session.id, key)
      : soul()?.readValue(id, key, agent, signal),
  })
  const manifestCheck = ctx.get(MANIFEST_CHECK_SERVICE)
  const recoveryState = createGenerationRecoveryState(join(dirname(options.moduleRoot), 'generation-recovery'))
  const initialization = createModuleInitialization(ctx)
  const mounts = new Map<string, MountedAgent>()
  const currentFor = (agent: Agent) => {
    const mounted = mounts.get(agent.id)
    return mounted?.agent === agent ? mounted : undefined
  }
  const agentQueues = new WeakMap<Agent, ReturnType<typeof createTargetQueue>>()
  const withAgent = <T>(agent: Agent, task: () => T | Promise<T>): Promise<T> => {
    let queue = agentQueues.get(agent)
    if (queue === undefined) { queue = createTargetQueue(); agentQueues.set(agent, queue) }
    return queue.run('assemble', task)
  }
  const releaseNow = async (sessionId: string, agent?: Agent): Promise<void> => {
    const current = mounts.get(sessionId)
    if (current === undefined) return
    if (agent !== undefined && current.agent !== agent) return
    mounts.delete(sessionId)
    updateParticipation(current.agent, current.moduleIds, [])
    ruleDiagnostics.invalidateIdentity(current.moduleIds)
    await current.fiber.dispose()
  }
  const release = async (sessionId: string, agent?: Agent): Promise<void> => {
    const current = mounts.get(sessionId)
    if (current !== undefined) await withAgent(current.agent, () => releaseNow(sessionId, agent))
  }

  const promote = (record: MountedAgent) => {
    if (!record.live || !record.committed || record.mutating || !isActive(record.agent)) return
    for (const item of record.prepared) {
      if (record.registrations.ready(item, false)) hooks.accepted(record.agent, item)
    }
  }
  const mount = (agent: Agent, plan: AgentPlan, snapshot: SourceSnapshot, assertCurrent?: () => void) => withAgent(agent, async () => {
    if (!isActive(agent)) return
    assertCurrent?.()
    const { prepared, duplicateIdentities } = plan
    for (const item of prepared) for (const name of item.services) {
      if (agent.ctx.get(name) === undefined) throw Object.assign(new Error(`模块 ${item.moduleId} 挂载所需宿主能力不可用：${name}`), { sourceModuleId: item.moduleId })
    }
    let current = mounts.get(agent.id)
    if (current && current.agent !== agent) {
      await release(agent.id, current.agent)
      if (!isActive(agent)) return
      current = undefined
    }
    if (current === undefined) {
      let scope: Context | undefined
      const root = agent.ctx.use({ name: 'prompt-tool-assembly', apply: (scopeCtx: Context) => { scope = scopeCtx } })
      try { await root } catch (error) { await root.dispose(); throw error }
      if (!isActive(agent)) { await root.dispose(); return }
      if (scope === undefined) { await root.dispose(); throw new Error('运行时配装作用域未初始化') }
      let rules: ReturnType<typeof createRuleRuntime>
      try { rules = createRuleRuntime(scope, { agent, externalAssembly: true, onOutcome: ruleDiagnostics.record, variableStore, manifestCheck, soulReminder: soul()?.reminder, persona: {
        inherited: name => { const key = scopeOf(agent.ctx); return key === undefined ? undefined : persona.section(key, name) },
        suspend: name => { const key = scopeOf(agent.ctx); return key === undefined ? undefined : options.personaCapture?.records(key).find(record => record.name === name)?.suspend() },
      } }) }
      catch (error) { await root.dispose(); throw error }
      const registrations = createAgentRegistrations({
        agent, scope, initialization, recoveryState,
        isActive: () => record.live && root.isLive && isActive(agent),
        onReady: () => promote(record),
        onFailure(owners, error) {
          if (!record.live || !isActive(agent) || record.mutating || !record.committed) return
          hooks.failed(agent, owners, error)
        },
      })
      const record: MountedAgent = { agent, rules, registrations, prepared: [], moduleIds: [],
        stamp: '', content: new Map(), dependencies: new Map(), live: true, committed: false, mutating: false,
        fiber: { dispose: () => {} } }
      const disposeFiber = ctx.effect(() => async () => {
        record.live = false
        try {
          rules.dispose()
          await registrations.dispose()
        } finally { await root.dispose() }
      }, `prompt-tool assembly ${agent.id}`)
      record.fiber = { dispose: async () => { await disposeFiber() } }
      mounts.set(agent.id, record)
      current = record
    }
    const record = current
    const previousModuleIds = record.moduleIds
    record.mutating = true
    try {
      await record.registrations.replace(plan.registrations)
      if (!isActive(agent)) { await releaseNow(agent.id, agent); return }
      assertCurrent?.()
      record.moduleIds = prepared.map(item => item.moduleId)
      record.rules.replace(prepared.filter(item => item.rules.length > 0).map(item => ({ moduleId: item.moduleId, rules: item.rules })))
      if (record.rules.needsProgramRoot()) {
        await ensureProgramRoot(agent)
        if (!isActive(agent)) {
          record.moduleIds = previousModuleIds
          await releaseNow(agent.id, agent)
          return
        }
        assertCurrent?.()
      }
      ruleDiagnostics.invalidateIdentity([...new Set([...record.prepared.filter(item => !prepared.includes(item)).map(item => item.moduleId),
        ...prepared.filter(item => !record.prepared.includes(item)).map(item => item.moduleId)])])
      record.prepared = prepared
      record.dependencies = snapshot.dependencies
      record.stamp = snapshot.stamp; record.content = snapshot.content; record.committed = true
      updateParticipation(agent, previousModuleIds, record.moduleIds)
      for (const item of duplicateIdentities) {
        const where = item.channel === 'kind' ? `显式 sourceKind ${JSON.stringify(item.identity)}` : `去重身份 ${JSON.stringify(item.identity)}`
        warnOnce(item.suspectedCopy
          ? `模块 ${item.moduleIds.join('、')} 疑似由复制产生同一个${where}（dedupe: session/batch）：去重按模块各记一份，两份正文都会注入，请改 rule id 或显式 identity 以区分`
          : `模块 ${item.moduleIds.join('、')} 声明了同一个${where}（dedupe: session/batch）：去重按模块各记一份，两模块各自注入；同一模块内才共享这份去重`)
      }
    } catch (error) {
      record.moduleIds = previousModuleIds
      if (mountRecoveryFailed(error)) {
        await releaseNow(agent.id, agent)
      }
      throw error
    } finally { record.mutating = false }
    promote(record)
  })

  const restore = (agent: Agent, prepared: PreparedAssembly[], snapshot: SourceSnapshot) =>
    mount(agent, { prepared, registrations: planRegistrations(prepared), duplicateIdentities: [] }, snapshot)

  function attachToolSteps(knows: (agent: Agent) => boolean, ensureFresh: (agent: Agent) => Promise<void>) {
    return installToolStepAssembly(ctx, {
      knows, ensureFresh,
      assemble: (context, invoke) => {
        const ids = [...(currentFor(context.agent!)?.moduleIds ?? [])]
        const assemble = () => withAgent(context.agent!, async () => {
          if (JSON.stringify(currentFor(context.agent!)?.moduleIds ?? []) !== JSON.stringify(ids)) throw new Error('记忆授权核验期间装配模块已变化')
          const current = currentFor(context.agent!)
          current?.registrations.refreshVisibility()
          try { current?.rules.prepareAssembly(context) } catch (error) {
            if (mountRecoveryFailed(error)) await releaseNow(context.agent!.id, context.agent)
            warn(error)
          }
          context.signal?.throwIfAborted()
          return invoke()
        })
        return soul()?.withMemory(ids, context.agent!, context.signal, assemble) ?? assemble()
      },
      prepareToolSurface: context => currentFor(context.agent!)?.rules.prepareToolSurface(context),
      settlePresentation: (assembly, context) => currentFor(context.agent!)?.rules.settlePresentation(assembly, context) ?? Promise.resolve(assembly),
      settle: (assembly, context) => currentFor(context.agent!)?.rules.settleToolSurface(assembly, context) ?? Promise.resolve(assembly),
    })
  }

  return {
    initialize: persona.initialize,
    settled: () => initialization.settled(),
    currentFor, mount, restore, release, attachToolSteps,
    moduleIds: (sessionId: string) => mounts.get(sessionId)?.moduleIds ?? [],
    agents: () => [...mounts.values()].map(entry => entry.agent),
    async dispose() {
      try { for (const id of mounts.keys()) await release(id) }
      finally { await persona.dispose() }
    },
  }
}
