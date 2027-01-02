import type { Context, Events } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PromptSection, PromptAssembly, PromptPresentation, AssembleContext } from '@deepseek-ai/dsh-system-prompt'
import type { PromotionPool } from './promotion-pool.ts'
import type { PreStepPromotion, PreStepOutcomeReport } from './pre-step-source.ts'
import type { RulePlan } from './compile/rule-definition.ts'
import type { ConditionPlan } from './compile/condition-tree.ts'
import type { VariableAdapter, VariableSnapshot } from './compile/prompt-config.ts'
import type { Rule, RuleFrame } from './conditions/evaluation.ts'
import type { WarnOnce } from './shared.ts'
import type { RuleRecord } from './runtime/rule-bindings.ts'
import { scheduleActions } from './execution/schedule.ts'
import { createRuleBindings } from './runtime/rule-bindings.ts'
import { sourceError } from './runtime/bind-rule.ts'
import { withPreStepFilters } from './executor.ts'
import { dispatchEvent } from './runtime/dispatch-event.ts'
import { createLayerRuntime } from './layers.ts'
import { preserveRetryOrder } from './actions/request-retry.ts'
import { stateLossListener } from './actions/registration.ts'
import { validateDeliverySources } from './rule-spec.ts'
import { ruleFrame } from './conditions/evaluation.ts'
import { createWarnOnce } from './shared.ts'
import { preStepRegistrations } from './runtime/pre-step-registrations.ts'
import { assemblyPolicies } from './runtime/assembly-policies.ts'
import { toolStepPolicy } from './runtime/tool-step-policy.ts'
import { scopeChainOf, scopeOf } from '@deepseek-ai/dsh-scope'
import { installToolStepAssembly } from './tool-step-assembly.ts'
import { createHostControlAgent } from './host-control-agent.ts'
import { createSectionPresentation } from './sections.ts'

export interface RuleVariableStore extends VariableAdapter {
  read(moduleId: string, context?: { agent?: unknown; signal?: AbortSignal }): VariableSnapshot
  readRuntime?(moduleId: string, key: string, context?: { agent?: unknown; signal?: AbortSignal }): string | undefined
}

export interface RuleManifestCheck {
  read(moduleId: string): boolean | undefined
}

export interface MemoryReminderFact { count: number; pendingVersion: string; epoch: number; due: boolean }
export interface RuleMemoryReminder { read(moduleId: string, agent: unknown): MemoryReminderFact | undefined }

export interface RuleOutcomeReport extends PreStepOutcomeReport {
  moduleId?: string
  identityOutcome?: 'matched' | 'target-mismatch' | 'condition-miss' | 'condition-unavailable' | 'error'
  definitionRevision?: string
  actionId?: string
  agentId?: string
  reason?: string
}

export interface RuleSourceLike {
  moduleId: string
  rules: RulePlan
}

export interface MountRuleSourcesOptions {
  externalAssembly?: boolean
  persona?: {
    inherited(name: string): PromptSection | undefined
    suspend?(name: string): (() => void) | undefined
  }
  agent?: Agent
  plugin?: string
  warnOnce?: WarnOnce
  variableStore?: RuleVariableStore
  manifestCheck?: RuleManifestCheck
  memoryReminder?: RuleMemoryReminder
  promotion?: PreStepPromotion
  promotionPool?: PromotionPool
  onOutcome?(report: RuleOutcomeReport): void
}

export interface RuleRuntime {
  replace(sources: readonly RuleSourceLike[]): void
  prepareAssembly(context?: AssembleContext): void
  needsProgramRoot(): boolean
  prepareToolSurface(context: AssembleContext): void
  settleToolSurface(assembly: PromptAssembly, context: AssembleContext): Promise<PromptAssembly>
  settlePresentation(assembly: PromptPresentation, context: AssembleContext): Promise<PromptPresentation>
  dispose(): void
}

export type AssemblyFrame = (context: AssembleContext, assembly?: Partial<PromptPresentation>) => RuleFrame

function readsStepModel(node: ConditionPlan['when']): boolean {
  if (!node) return false
  if ('children' in node) return node.children.some(readsStepModel)
  return node.predicate === 'scope' && node.options.modelScope !== undefined && node.options.modelScope !== 'all'
}

export function createRuleRuntime(ctx: Context, options: MountRuleSourcesOptions = {}): RuleRuntime {
  const warnOnce = options.warnOnce ?? createWarnOnce(ctx, options.plugin ?? 'rule-engine')
  const preStep = preStepRegistrations(ctx, options, warnOnce)
  let active = true
  let records = new Map<string, RuleRecord>()
  let schedule = scheduleActions([], [])
  const sectionPresentation = createSectionPresentation(ctx, () => layers?.sectionNames() ?? [])
  const listeners = new Map<string, () => void>()
  const ruleOwners = new WeakMap<Rule, string>()
  const report: RuleFrame['onOutcome'] = options.onOutcome === undefined ? undefined : (rule, channel, outcome) => {
    if (rule) options.onOutcome!({ moduleId: ruleOwners.get(rule), ruleId: rule.id, channel, outcome })
  }
  const assemblyFrames = new WeakMap<AssembleContext, RuleFrame>()
  const assemblyFrame: AssemblyFrame = (context, assembly = {}) => {
    let frame = assemblyFrames.get(context)
    if (frame === undefined) {
      frame = ruleFrame('system-prompt/assemble', [assembly, context], warnOnce, ctx, report)
      assemblyFrames.set(context, frame)
    }
    return frame
  }
  let layers: ReturnType<typeof createLayerRuntime> | undefined
  const hostControls = createHostControlAgent(() => records.values(), options.onOutcome, options.agent, ctx,
    (channel, args) => ruleFrame(channel, args, warnOnce, ctx, report))
  let releaseAssembly: (() => void) | undefined
  const bindings = createRuleBindings(ctx, {
    ...options, plugin: options.plugin ?? 'rule-engine', warnOnce, promotionPool: preStep.pool,
    hostControls, owners: ruleOwners, registerPreStep: preStep.registerPreStep,
  })
  const policies = assemblyPolicies(ctx, {
    options, warnOnce, assemblyFrame, schedule: () => schedule, sources: () => records.values(),
  })

  const publishPoints = () => {
    let rebindSections = false
    for (const [key, { point }] of schedule.points) {
      if (listeners.has(key)) continue
      const prepend = point.waterfallPosition === 'outermost'
      if (point.channel === 'system-prompt/assemble' && prepend) rebindSections = true
      const dispatch = dispatchEvent(ctx, point, () => schedule.points.get(key)?.handlers ?? [], warnOnce, report, () => active,
        (context, assembly) => options.externalAssembly === true || releaseAssembly !== undefined
          ? assemblyFrame(context, assembly) : ruleFrame('system-prompt/assemble', [assembly, context], warnOnce, ctx, report))
      const listener = point.channel === 'ptc-runtime/state-lost' ? stateLossListener(ctx, options.agent, dispatch)
        : prepend && point.channel === 'agent/pre-step' ? withPreStepFilters(dispatch) : dispatch
      listeners.set(key, ctx.on(point.channel as keyof Events, listener, prepend ? { prepend: true } : undefined))
    }
    for (const [key, off] of listeners) {
      if (schedule.points.has(key)) continue
      off()
      listeners.delete(key)
    }
    if (rebindSections) sectionPresentation.bind()
  }

  let eventModel = false
  const needsAssembly = () => eventModel || runtime.needsProgramRoot() || schedule.replacesContexts || schedule.personas.length > 0

  const activate = (sources: readonly RuleSourceLike[]) => {
    records = bindings.synchronize(sources)
    hostControls.reset()
    const text = [...records.values()].flatMap(record => record.text)
    if (text.length > 0) layers ??= createLayerRuntime(ctx, warnOnce, { agent: options.agent, turnStopBudgets: new Map(), sourceError })
    layers?.replace(text)
    schedule = scheduleActions(records.values(), layers?.entries() ?? [])
    eventModel = options.externalAssembly !== true && [...records.values()].some(record => record.handlers.some(({ point, rule, id }) =>
      (point.channel === 'tools/result' || point.channel === 'tools/ptc-dispatch-log')
      && (readsStepModel(rule.conditionPlan.when) || readsStepModel(rule.conditionPlan.actions[id]))))
    const preflight = () => ruleFrame('system-prompt/assemble', [{}, { agent: options.agent }], warnOnce, ctx)
    hostControls.preflight(preflight, 'before')
    policies.prepareSubagentParams({}, true)
    const personaPlan = policies.preparePersona({}, true)
    publishPoints()
    if (options.externalAssembly !== true && releaseAssembly === undefined && needsAssembly()) {
      const scope = scopeOf(ctx)
      releaseAssembly = installToolStepAssembly(ctx, {
        knows: agent => active && needsAssembly()
          && (options.agent === undefined ? scope === undefined || scopeChainOf(agent).includes(scope) : agent === options.agent),
        ensureFresh: async () => {},
        assemble: (context, invoke) => { runtime.prepareAssembly(context); return invoke() },
        prepareToolSurface: context => runtime.prepareToolSurface(context),
        settlePresentation: (assembly, context) => runtime.settlePresentation(assembly, context),
        settle: (assembly, context) => runtime.settleToolSurface(assembly, context),
      })
    }
    if (personaPlan !== undefined) policies.commitPersona(personaPlan)
    preStep.releaseUnused()
    bindings.commit()
    layers?.commit(text)
    if (releaseAssembly && !needsAssembly()) {
      releaseAssembly()
      releaseAssembly = undefined
    }
  }

  let accepted: RuleSourceLike[] = []
  const runtime: RuleRuntime = {
    replace(sources) {
      if (!active) throw new Error('rule runtime disposed')
      if (sources.length === accepted.length && sources.every((source, i) =>
        source.moduleId === accepted[i]!.moduleId && source.rules === accepted[i]!.rules)) return
      validateDeliverySources(sources)
      const finishRetries = preserveRetryOrder(ctx)
      try {
        activate(sources)
        accepted = sources.map(({ moduleId, rules }) => ({ moduleId, rules }))
        sectionPresentation.invalidate(options.agent?.session)
      } catch (error) {
        try { activate(accepted) }
        catch (restoreError) {
          throw Object.assign(new AggregateError([error, restoreError],
            `rule source replacement and recovery failed: ${(error as Error).message}; ${(restoreError as Error).message}`),
          { moduleId: (error as { moduleId?: string }).moduleId, recoveryFailed: true })
        }
        throw error
      } finally {
        finishRetries?.()
      }
    },
    ...toolStepPolicy(ctx, {
      options, hostControls, assemblyFrame, resetFrame: context => assemblyFrames.delete(context),
      warnOnce, report, isActive: () => active, schedule: () => schedule, policies,
    }),
    needsProgramRoot() {
      return schedule.toolSurfaces.length > 0 || schedule.descriptions.length > 0 || schedule.resultEdits.length > 0
        || [...records.values()].some(record => record.subagentParams.length > 0 || hostControls.has(record))
    },
    dispose() {
      if (!active) return
      active = false
      sectionPresentation.invalidate(options.agent?.session)
      sectionPresentation.dispose()
      releaseAssembly?.()
      policies.dispose()
      bindings.dispose()
      records.clear()
      layers?.dispose()
      for (const release of listeners.values()) release()
      listeners.clear()
      schedule = scheduleActions([], [])
      accepted = []
      preStep.dispose()
      hostControls.dispose()
    },
  }
  sectionPresentation.bind()
  return runtime
}

/** 可归因挂载错误携带 moduleId，原错误保留在 cause。 */
export function mountRuleSources(ctx: Context, sources: readonly RuleSourceLike[], options: MountRuleSourcesOptions = {}) {
  validateDeliverySources(sources)
  const runtime = createRuleRuntime(ctx, options)
  try { runtime.replace(sources) } catch (error) { runtime.dispose(); throw error }
  return () => runtime.dispose()
}
