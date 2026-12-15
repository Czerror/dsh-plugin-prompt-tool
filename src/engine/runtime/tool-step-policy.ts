import type { Context } from '@deepseek-ai/cordis'
import type { AssembleContext, PromptPresentation } from '@deepseek-ai/dsh-system-prompt'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { DescriptionPlan } from '../actions/assembly.ts'
import type { RuleFrame } from '../conditions/evaluation.ts'
import type { HostControlAgent } from '../host-control-agent.ts'
import type { ResultTextPlan } from '../result-text.ts'
import type { RuleOutcomeReport, RuleRuntime } from '../rule-runtime.ts'
import type { AssemblyOptions, PersonaPlan, assemblyPolicies } from './assembly-policies.ts'
import { compareEntries } from '../execution/schedule.ts'
import { ruleFrame, actionMatches } from '../conditions/evaluation.ts'
import { stripPersonaIdentity } from '../actions/persona.ts'
import { toolStepFor, toolStepForAssembly } from '../tool-scope.ts'
import { applyToolDescriptions } from '../actions/assembly.ts'
import { applyTransportDescriptions, toolDescriptionObservation, settleSkillDescriptions, skillDescriptionObservation } from '../tool-metadata.ts'

interface ToolStepOptions extends AssemblyOptions {
  hostControls: HostControlAgent
  resetFrame(context: AssembleContext): void
  report: RuleFrame['onOutcome']
  isActive(): boolean
  policies: ReturnType<typeof assemblyPolicies>
}

type ToolStepPolicy = Pick<RuleRuntime, 'prepareAssembly' | 'prepareToolSurface' | 'settlePresentation' | 'settleToolSurface'>
type DescriptionTarget = Partial<Record<'toolDescriptions' | 'skillDescriptions', DescriptionPlan['entries']>>

export function toolStepPolicy(ctx: Context, { options, hostControls, assemblyFrame, resetFrame, warnOnce, report, isActive, schedule: currentSchedule, policies }: ToolStepOptions): ToolStepPolicy {
  const resultTextOwner = {}
  const assemblyPersonaPlans = new WeakMap<AssembleContext, PersonaPlan>()
  const captured = new WeakMap<AssembleContext, ReturnType<typeof currentSchedule>>()
  const scheduleOf = (context: AssembleContext) => captured.get(context) ?? currentSchedule()

  return {
    prepareAssembly(context) {
      if (!isActive()) return
      const schedule = currentSchedule()
      if (context !== undefined) {
        resetFrame(context)
        captured.set(context, schedule)
      }
      const step = toolStepFor(context)
      hostControls.prepare(() => assemblyFrame(context ?? { agent: options.agent }), step, context)
      const delegation = policies.prepareSubagentParams(context)
      if (step != null) {
        step.subagentParams = delegation.values
        step.subagentObservations = delegation.observations
        const entries = schedule.resultEdits
        const frames = new WeakMap<ToolExecution, RuleFrame>()
        const plans = entries.map(entry => Object.freeze<ResultTextPlan>({
          ...entry.handler.resultTextPlan!, owner: resultTextOwner, entry,
          edits: Object.freeze(entry.handler.resultTextPlan!.edits.map(value => Object.freeze({ ...value }))),
          matches(exec, result) {
            let frame = frames.get(exec)
            if (frame === undefined) {
              frame = ruleFrame('tools/post-execute', [exec, result], warnOnce, ctx, report)
              frame.subject.model = step.modelSelection?.model
              frames.set(exec, frame)
            }
            return actionMatches(entry, frame)
          },
        }))
        step.resultTextPlans = Object.freeze([...(step.resultTextPlans ?? []).filter(plan => plan.owner !== resultTextOwner), ...plans]
          .sort((a, b) => compareEntries(a.entry, b.entry)))
      }
      const descriptions = schedule.descriptions
      if (descriptions.length > 0) {
        const frame = assemblyFrame(context!)
        if (step != null) step.toolDescriptionSource ??= step.toolSet.view(context!.agent)
        for (const entry of descriptions) for (const field of ['toolDescriptions', 'skillDescriptions'] as const) {
          const edits = (entry.action.target as DescriptionTarget)[field]
          if (!edits?.length) continue
          const hit = actionMatches(entry, frame)
          const accepted = frame.frozenActionMatches ??= new Map<object, boolean>()
          accepted.set(entry, hit)
          const outcome = frame.actionOutcomes.get(entry) ?? 'miss'
          const ruled = frame.decisions.get(entry.rule)
          const condition = (ruled?.outcome === 'unavailable' ? entry.rule.conditionTrees?.when
            : entry.bypassRuleWhen || ruled?.hit ? entry.action.conditions : undefined) as { tool?: { name: string } } | undefined
          const missingTool = outcome === 'unavailable' && step != null && condition?.tool !== undefined
            && !step.toolDescriptionSource!.has(condition.tool.name) ? condition.tool.name : undefined
          const conditionReason = missingTool === undefined ? undefined
            : `tool condition ${JSON.stringify(missingTool)} target missing from resolved tool step; skipped`
          const reasons: string[] = []
          const plan = { entries: Object.freeze(hit ? edits.map(value => Object.freeze({ ...value })) : []),
            plugin: `module:${entry.sourceModuleId}/rule:${entry.rule.id}`, warnOnce, owner: ctx }
          if (hit) {
            if (step == null) reasons.push(`assembly.${field} requires a resolved tool step; skipped`)
            else if (field === 'toolDescriptions') applyToolDescriptions(step.toolDescriptionSource!, [...(step.toolDescriptions ?? []), plan].map(source => ({ ...source, entries: source.entries.filter(value => value.name !== 'run_code'), source })), (value, reason) => { if (value.source === plan) reasons.push(reason) })
          }
          const observation = Object.freeze<RuleOutcomeReport>({ moduleId: entry.sourceModuleId, ruleId: entry.rule.id, channel: field === 'toolDescriptions' ? 'tool:descriptions' : 'skill:descriptions',
            actionId: entry.id, agentId: context!.agent?.id, definitionRevision: entry.rule.definitionRevision,
            outcome: reasons.length > 0 ? 'unavailable' : outcome,
            identityOutcome: reasons.length > 0 ? 'target-mismatch' : hit ? 'matched' : outcome === 'error' ? 'error' : outcome === 'unavailable' ? 'condition-unavailable' : 'condition-miss',
            ...(reasons.length > 0 ? { reason: reasons.join('; ') } : conditionReason === undefined ? {} : { reason: conditionReason }) })
          if (step == null) { try { options.onOutcome?.(observation) } catch {} }
          else {
            const plans = step[field] ??= []
            plans.push(Object.freeze(Object.assign(plan, { observation })))
          }
        }
      }
      const plan = policies.preparePersona(context)
      if (plan !== undefined) {
        policies.commitPersona(plan)
        if (context !== undefined) assemblyPersonaPlans.set(context, plan)
      }
    },
    prepareToolSurface(context) {
      const handlers = scheduleOf(context).toolSurfaces
      if (handlers.length === 0) return
      const frame = assemblyFrame(context)
      const step = toolStepForAssembly(context)
      const candidates = step === undefined ? undefined : new Set(step.originalToolSet.view(context.agent).keys())
      for (const entry of handlers) {
        if (!isActive()) break
        if (!actionMatches(entry, frame)) { entry.miss?.(frame); continue }
        entry.handler.prepareToolSurface!(context, candidates)
      }
    },
    async settlePresentation(assembly, context) {
      const frame = assemblyFrame(context, assembly)
      let result = assembly
      const handlers = scheduleOf(context).toolSurfaces
      for (const entry of handlers) {
        if (!isActive()) break
        if (!actionMatches(entry, frame)) { entry.miss?.(frame); continue }
        result = await entry.handler(result, context, () => result, frame) as PromptPresentation
      }
      return stripPersonaIdentity(result, assemblyPersonaPlans.get(context), options.onOutcome, context.agent?.id)
    },
    async settleToolSurface(assembly, context) {
      const result = applyTransportDescriptions(assembly, toolStepForAssembly(context))
      await settleSkillDescriptions(ctx, context)
      for (const observation of assemblyPersonaPlans.get(context)?.instructionsObservations ?? []) {
        try { options.onOutcome?.(observation) } catch {}
      }
      for (const observation of toolStepFor(context)?.subagentObservations ?? []) {
        try { options.onOutcome?.(observation) } catch {}
      }
      hostControls.observe(toolStepFor(context))
      for (const plan of toolStepFor(context)?.toolDescriptions ?? []) if (plan.owner === ctx) {
        try { options.onOutcome?.(toolDescriptionObservation(plan, toolStepFor(context))) } catch {}
      }
      for (const plan of toolStepFor(context)?.skillDescriptions ?? []) if (plan.owner === ctx) {
        try { options.onOutcome?.(skillDescriptionObservation(plan, toolStepFor(context))) } catch {}
      }
      return result
    },
  }
}
