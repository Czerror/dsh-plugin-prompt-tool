import type { Context } from '@deepseek-ai/cordis'
import type { SkillCatalogSnapshot, SkillRegistry, SkillSummary, SkillViewOptions } from '@deepseek-ai/dsh-skill'
import type { AssembleContext, PromptAssembly } from '@deepseek-ai/dsh-system-prompt'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { RuleOutcomeReport } from './rule-runtime.ts'
import type { StepDescriptionPlan, ToolStep } from './tool-scope.ts'
import { applyToolDescriptions } from './actions/assembly.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { toolStepFor, toolStepForAssembly } from './tool-scope.ts'

const validationLookups = new WeakSet<SkillViewOptions>()

export function applyTransportDescriptions(assembly: PromptAssembly, step: ToolStep | undefined): PromptAssembly {
  if (step === undefined || step.transportDescriptionsApplied) return assembly
  step.transportDescriptionsApplied = true
  const plans = (step.toolDescriptions ?? []).map(plan => ({ ...plan,
    entries: plan.entries.filter(entry => entry.name === 'run_code'), source: plan,
  })).filter(plan => plan.entries.length > 0)
  if (plans.length === 0) return assembly
  const view = new Map((assembly.tools ?? []).filter(tool => tool.name === 'run_code').map(tool => [tool.name, tool]))
  const reasons = step.transportDescriptionReasons = new Map<StepDescriptionPlan, string[]>()
  const described = applyToolDescriptions(view, plans, (plan, reason) => {
    const current = reasons.get(plan.source) ?? []
    current.push(reason)
    reasons.set(plan.source, current)
  })
  if (described === view) return assembly
  return { ...assembly, tools: assembly.tools.map(tool => described.get(tool.name) ?? tool) }
}

export function toolDescriptionObservation(plan: StepDescriptionPlan, step: ToolStep | null | undefined): RuleOutcomeReport {
  const reasons = step?.transportDescriptionReasons?.get(plan)
  if (reasons === undefined) return plan.observation
  return { ...plan.observation, outcome: 'unavailable', identityOutcome: 'target-mismatch',
    reason: [plan.observation.reason, ...reasons].filter(Boolean).join('; ') }
}

export async function settleSkillDescriptions(ctx: Context, context: AssembleContext) {
  const step = toolStepForAssembly(context)
  if (step === undefined || step.skillDescriptionsSettled || !step.skillDescriptions?.some(plan => plan.entries.length > 0)) return
  step.skillDescriptionsSettled = true
  const descriptions = step.skillDescriptions
  const reasons = step.skillDescriptionReasons = new Map<StepDescriptionPlan, string[]>()
  const unavailable = (reason: string) => {
    for (const plan of descriptions) if (plan.entries.length > 0) {
      reasons.set(plan, [reason])
      plan.warnOnce(`${plan.plugin}: ${reason}`)
    }
  }
  const skills = ctx.get('skills')
  if (skills === undefined) { unavailable('assembly.skillDescriptions requires skills service; skipped'); return }
  let snapshot
  try {
    const lookup = { scope: context.agent, cwd: context.agent?.session?.header?.cwd, signal: context.signal }
    validationLookups.add(lookup)
    snapshot = await skills.snapshot(lookup)
    context.signal?.throwIfAborted()
  } catch (error) {
    context.signal?.throwIfAborted()
    unavailable(`assembly.skillDescriptions skill discovery unavailable: ${String((error as { message?: unknown } | null)?.message ?? error)}; skipped`)
    return
  }
  applyToolDescriptions(new Map(snapshot.skills.map(skill => [skill.name, skill])), step.skillDescriptions, (plan, reason) => {
    const current = reasons.get(plan) ?? []
    current.push(reason)
    reasons.set(plan, current)
  }, 'skillDescriptions')
}

export function skillDescriptionObservation(plan: StepDescriptionPlan, step: ToolStep | null | undefined): RuleOutcomeReport {
  const reasons = step?.skillDescriptionReasons?.get(plan)
  if (reasons === undefined) return plan.observation
  return { ...plan.observation, outcome: 'unavailable', identityOutcome: 'target-mismatch', reason: reasons.join('; ') }
}

export async function readSkillCatalog(skills: Pick<SkillRegistry, 'list'>, lookup: SkillViewOptions, context: AssembleContext) {
  validationLookups.add(lookup)
  const result = await skills.list(lookup)
  if (!Array.isArray(result)) return []
  const step = toolStepFor(context)
  if (!step?.skillDescriptionsSettled || step.status === 'closed' || context.signal?.aborted) return result
  const plans = step.skillDescriptions!.filter(plan => !step.skillDescriptionReasons?.has(plan))
  const view = new Map(result.map(skill => [skill.name, skill]))
  const described = applyToolDescriptions(view, plans, undefined, 'skillDescriptions')
  return described === view ? result : result.map(skill => described.get(skill.name)!)
}

export function installSkillDescriptionProjection(ctx: Context) {
  const calls = new AsyncLocalStorage<Pick<ToolExecution, 'agent' | 'signal'>>()
  let active = true
  const releases = [
    ctx.on('agent/pre-step', (context, next) => calls.run(context, next), { global: true, prepend: true }),
    ctx.on('tools/execute', (context, next) => calls.run(context, next), { global: true, prepend: true }),
  ]
  releases.push(ctx.on('internal/get', (_caller, name, _error, next) => {
    const service: SkillRegistry | undefined = next()
    if (name !== 'skills' || service === undefined) return service
    return new Proxy(service, { get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver)
      if (property !== 'snapshot' && property !== 'get' && property !== 'list') return value
      type Method = SkillRegistry[typeof property]
      const invoke = value as (...args: Parameters<Method>) => ReturnType<Method>
      return async (...args: Parameters<Method>) => {
        const context = calls.getStore()
        const lookup = (property === 'get' ? args[1] : args[0]) as SkillViewOptions | undefined
        const step = active && context?.agent !== undefined && lookup?.scope === context.agent && !validationLookups.has(lookup) ? toolStepFor(context) : undefined
        const plans = step?.status === 'sealed' ? step.skillDescriptions?.filter(plan => !step.skillDescriptionReasons?.has(plan)) : undefined
        const result = await Reflect.apply(invoke, target, args)
        if (!active || step?.status !== 'sealed' || context?.signal?.aborted || lookup?.signal?.aborted || !plans?.length || result === undefined) return result
        const skills = property === 'snapshot' ? (result as SkillCatalogSnapshot).skills
          : property === 'list' ? result as SkillSummary[] : [result as SkillSummary]
        const view = new Map(skills.map(skill => [skill.name, skill]))
        const selected = property === 'get' ? plans.map(plan => ({ ...plan, entries: plan.entries.filter(entry => view.has(entry.name)) })) : plans
        const described = applyToolDescriptions(view, selected, undefined, 'skillDescriptions')
        if (view === described) return result
        const projected = skills.map(skill => described.get(skill.name)!)
        return property === 'snapshot' ? { ...result, skills: projected } : property === 'list' ? projected : projected[0]
      }
    } })
  }, { global: true }))
  return () => { active = false; releases.reverse().forEach(release => release()); calls.disable() }
}
