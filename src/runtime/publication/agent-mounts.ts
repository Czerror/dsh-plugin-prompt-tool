import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import type { AgentAssemblyOptions } from '../agent-assembly.ts'
import type { RuleDiagnosticsLedger } from '../rule-diagnostics.ts'
import { createRuleRuntime } from '../../../engine/rule-runtime.mjs'
import { ensureProgramRoot } from '../../../engine/tool-registry-root.mjs'
import { installToolStepAssembly } from '../../../engine/tool-step-assembly.mjs'
import { loadStandingMountFor } from '../../../engine/conditions/index.mjs'
import { MANIFEST_CHECK_SERVICE, SOUL_SELF_SERVICE } from '../../../engine/service-names.mjs'
import { createTargetQueue } from '../../shared/target-queue.ts'
import { createGenerationRecoveryState } from '../../host/generation-recovery-state.ts'
import { createModuleVariableAdapter } from '../module-variable-adapter.ts'
import { soulReminderOf, soulRuntimeValueOf } from '../soul-runtime.ts'
import { createAgentRegistrations } from '../capabilities/agent-registrations.ts'
import type { PreparedAssembly } from '../capabilities/prepare-module.ts'
import type { DuplicateIdentity } from '../capabilities/check-composition.ts'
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

export type MountedAgent = {
  agent: Agent; fiber: { dispose(): Promise<void> | void }; rules: ReturnType<typeof createRuleRuntime>
  registrations: ReturnType<typeof createAgentRegistrations>
  prepared: PreparedAssembly[]; moduleIds: readonly string[]; stamp: string
  content: ReadonlyMap<string, string>
  dependencies: ReadonlyMap<string, string>
  live: boolean; committed: boolean; mutating: boolean
}

export function mountRecoveryFailed(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'recoveryFailed' in error && error.recoveryFailed === true
}

export function createAgentMounts(ctx: Context, options: AgentAssemblyOptions, hooks: PublicationHooks) {
  const { isActive, warn, warnOnce, ruleDiagnostics } = hooks
  const persona = inheritedPersona(ctx, options.personaCapture, warn)
  const variableStore = createModuleVariableAdapter(options.moduleRoot, {
    sessionVariables: options.sessionVariables,
    runtimeValue: (id, key, agent, signal) => soulRuntimeValueOf(ctx, id, key, agent, signal),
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
    const soul = ctx.get(SOUL_SELF_SERVICE) as { detached?: (id: string, agent: Agent) => void } | undefined
    for (const id of current.moduleIds) soul?.detached?.(id, current.agent)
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
  const mount = async (agent: Agent, prepared: PreparedAssembly[], duplicateIdentities: DuplicateIdentity[], stamp: string, content: ReadonlyMap<string, string>,
    dependencies: ReadonlyMap<string, string>, assertCurrent?: () => void): Promise<void> => withAgent(agent, async () => {
    assertCurrent?.()
    for (const item of prepared) for (const name of item.services) {
      if (agent.ctx.get(name) === undefined) throw Object.assign(new Error(`模块 ${item.moduleId} 挂载所需宿主能力不可用：${name}`), { sourceModuleId: item.moduleId })
    }
    let current = mounts.get(agent.id)
    if (current && current.agent !== agent) {
      await release(agent.id, current.agent)
      current = undefined
    }
    if (current === undefined) {
      let scope: Context | undefined
      const root = agent.ctx.plugin({ name: 'prompt-tool-assembly', apply: (scopeCtx: Context) => { scope = scopeCtx } })
      try { await root } catch (error) { await root.dispose(); throw error }
      if (scope === undefined) { await root.dispose(); throw new Error('运行时配装作用域未初始化') }
      let rules: ReturnType<typeof createRuleRuntime>
      try { rules = createRuleRuntime(scope, { agent, externalAssembly: true, onOutcome: ruleDiagnostics.record, variableStore, standingMountFor: await loadStandingMountFor(), manifestCheck, soulReminder: soulReminderOf(ctx), persona: {
        inherited: name => { const key = scopeOf(agent.ctx); return key === undefined ? undefined : persona.section(key, name) },
        suspend: name => { const key = scopeOf(agent.ctx); return key === undefined ? undefined : options.personaCapture?.records(key).find(record => record.name === name)?.suspend() },
      } }) }
      catch (error) { await root.dispose(); throw error }
      const registrations = createAgentRegistrations({
        agent, scope, initialization, recoveryState,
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
      await record.registrations.replace(prepared)
      if (!isActive(agent)) { await releaseNow(agent.id, agent); return }
      assertCurrent?.()
      record.moduleIds = prepared.map(item => item.moduleId)
      record.rules.replace(prepared.filter(item => item.rules.length > 0).map(item => ({ moduleId: item.moduleId, rules: item.rules })))
      if (record.rules.needsProgramRoot()) await ensureProgramRoot(agent)
      ruleDiagnostics.invalidateIdentity([...new Set([...record.prepared.filter(item => !prepared.includes(item)).map(item => item.moduleId),
        ...prepared.filter(item => !record.prepared.includes(item)).map(item => item.moduleId)])])
      record.prepared = prepared
      record.dependencies = dependencies
      record.stamp = stamp; record.content = content; record.committed = true
      const soul = ctx.get(SOUL_SELF_SERVICE) as { attached?: (id: string, agent: Agent, boundary: number) => Promise<void>; detached?: (id: string, agent: Agent) => void } | undefined
      for (const id of previousModuleIds) if (!record.moduleIds.includes(id)) soul?.detached?.(id, agent)
      const boundary = typeof agent.session.readonlyView === 'function' ? agent.session.readonlyView().seq - 1 : agent.session.snapshotEvents().reduce((max, event) => Math.max(max, event.seq), -1)
      for (const id of record.moduleIds) if (!previousModuleIds.includes(id)) {
        void soul?.attached?.(id, agent, boundary).catch(error => warnOnce(`Soul参与界线登记失败：${String(error)}`))
      }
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

  function attachToolSteps(knows: (agent: Agent) => boolean, ensureFresh: (agent: Agent) => Promise<void>) {
    return installToolStepAssembly(ctx, {
      knows, ensureFresh,
      assemble: (context, invoke) => {
        const ids = [...(currentFor(context.agent!)?.moduleIds ?? [])]
        const soul = ctx.get(SOUL_SELF_SERVICE) as { withEvidence?: <T>(ids: readonly string[], agent: Agent, signal: AbortSignal | undefined, callback: () => Promise<T>) => Promise<T> } | undefined
        const assemble = () => withAgent(context.agent!, async () => {
          if (JSON.stringify(currentFor(context.agent!)?.moduleIds ?? []) !== JSON.stringify(ids)) throw new Error('证据准备期间装配模块已变化')
          const current = currentFor(context.agent!)
          current?.registrations.refreshVisibility()
          try { current?.rules.prepareAssembly(context) } catch (error) {
            if (mountRecoveryFailed(error)) await releaseNow(context.agent!.id, context.agent)
            warn(error)
          }
          context.signal?.throwIfAborted()
          return invoke()
        })
        return soul?.withEvidence ? soul.withEvidence(ids, context.agent!, context.signal, assemble) : assemble()
      },
      prepareToolSurface: context => currentFor(context.agent!)?.rules.prepareToolSurface(context),
      settlePresentation: (assembly, context) => currentFor(context.agent!)?.rules.settlePresentation(assembly, context) ?? Promise.resolve(assembly),
      settle: (assembly, context) => currentFor(context.agent!)?.rules.settleToolSurface(assembly, context) ?? Promise.resolve(assembly),
    })
  }

  return {
    initialize: persona.initialize,
    settled: () => initialization.settled(),
    currentFor, mount, release, attachToolSteps,
    moduleIds: (sessionId: string) => mounts.get(sessionId)?.moduleIds ?? [],
    agents: () => [...mounts.values()].map(entry => entry.agent),
    async dispose() {
      try { for (const id of mounts.keys()) await release(id) }
      finally { await persona.dispose() }
    },
  }
}
