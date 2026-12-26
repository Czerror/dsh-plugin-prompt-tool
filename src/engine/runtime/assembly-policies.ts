import type { Context } from '@deepseek-ai/cordis'
import type { AssembleContext } from '@deepseek-ai/dsh-system-prompt'
import type { scheduleActions } from '../execution/schedule.ts'
import type { AssemblyFrame, MountRuleSourcesOptions, RuleOutcomeReport } from '../rule-runtime.ts'
import type { WarnOnce } from '../shared.ts'
import type { SubagentDepth } from '../subagent-params.ts'
import type { RuleRecord } from './rule-bindings.ts'
import type { RuleAudience } from '../audience.ts'
import { completeRuleSections, hasSectionAppend } from '../rules/link-deliveries.ts'
import { actionMatches } from '../conditions/evaluation.ts'
import { getService, isDelegated, matchesAudience } from '../shared.ts'
import { PERSONA_PREFIX, planPersonaActions } from '../actions/persona.ts'
import { subagentParamsStatus } from '../subagent-params.ts'

export type PersonaPlan = ReturnType<typeof planPersonaActions> & { instructionsObservations?: RuleOutcomeReport[] }
interface MountedPersona { plan: PersonaPlan; releases: Array<() => void>; restores: Array<() => void> }
export interface AssemblyOptions {
  options: MountRuleSourcesOptions
  warnOnce: WarnOnce
  assemblyFrame: AssemblyFrame
  schedule(): ReturnType<typeof scheduleActions>
}

export function assemblyPolicies(ctx: Context, { options, warnOnce, assemblyFrame, schedule, sources }: AssemblyOptions & { sources(): Iterable<RuleRecord> }) {
  const sectionPolicies = new Map<RuleAudience, { complete: boolean; append: boolean }>()
  let published: ReturnType<typeof schedule> | undefined
  const sectionPolicy = (audience: RuleAudience) => {
    const current = schedule()
    if (current !== published) {
      published = current
      sectionPolicies.clear()
    }
    let policy = sectionPolicies.get(audience)
    if (!policy) {
      const rules = [...sources()].flatMap(record => record.source.rules)
      policy = { complete: completeRuleSections(rules, audience).length > 0, append: hasSectionAppend(rules, audience) }
      sectionPolicies.set(audience, policy)
    }
    return policy
  }
  let persona: MountedPersona | undefined
  const releasePersona = (current?: MountedPersona) => {
    if (current === undefined) return
    for (const off of current.releases.splice(0).reverse()) off()
    for (const restore of current.restores.splice(0).reverse()) restore()
  }
  const installPersona = (plan: PersonaPlan) => {
    const current: MountedPersona = { plan, releases: [], restores: [] }
    try {
      const prompt = getService<Context['systemPrompt']>(ctx, 'systemPrompt')!
      for (const section of plan.sections) {
        const restore = options.persona?.suspend?.(section.name)
        if (restore !== undefined) current.restores.push(restore)
        current.releases.push(prompt.section(section))
      }
      if (plan.suppressRuntimeContext) current.releases.push(prompt.suppressRuntimeContext())
      return current
    } catch (error) {
      try { releasePersona(current) } catch (cleanupError) {
        throw Object.assign(new AggregateError([error, cleanupError], `persona registration and cleanup failed: ${String((error as Error).message)}; ${String((cleanupError as Error).message)}`), { recoveryFailed: true })
      }
      throw error
    }
  }
  const commitPersona = (plan: PersonaPlan) => {
    const old = persona?.plan
    if (old?.customPrefix === plan.customPrefix && old?.identityEntries?.length === plan.identityEntries?.length
      && old?.identityEntries?.every((entry, index) => entry === plan.identityEntries![index])
      && old?.suppressRuntimeContext === plan.suppressRuntimeContext && old.sections.length === plan.sections.length
      && old.sections.every((section, index) => (['name', 'text', 'order', 'complete', 'interpolate'] as const).every(key => section[key] === plan.sections[index]![key]))) return
    releasePersona(persona)
    persona = undefined
    try { persona = installPersona(plan) }
    catch (error) {
      if (old !== undefined) {
        try { persona = installPersona(old) }
        catch (restoreError) {
          throw Object.assign(new AggregateError([error, restoreError], `persona replacement and recovery failed: ${String((error as Error).message)}; ${String((restoreError as Error).message)}`), { recoveryFailed: true })
        }
      }
      throw error
    }
  }
  const preparePersona = (context: AssembleContext = {}, preview = false) => {
    const entries = schedule().personas
    if (entries.length === 0 && persona === undefined && options.persona === undefined) return undefined
    context = context.agent === undefined ? { agent: options.agent, ...context } : context
    context.signal?.throwIfAborted()
    if (entries.length > 0 && context.agent === undefined) throw new TypeError('persona rules require the real Agent')
    const audience = isDelegated(context.agent?.session) ? 'subagent' : 'main'
    const frame = assemblyFrame(context)
    const selected = entries.filter(entry => {
      if (!matchesAudience(entry.action.audience, audience)) { frame.actionOutcomes.set(entry, 'miss'); return false }
      return actionMatches(entry, frame)
    })
    if (!preview) for (const entry of entries) {
      if (entry.action.stripDefaultIdentity === undefined || selected.includes(entry)) continue
      const outcome = frame.decisions.get(entry.rule)?.outcome ?? 'miss'
      try { options.onOutcome?.({ moduleId: entry.sourceModuleId, ruleId: entry.rule.id, channel: `persona:identity:${entry.action.stripDefaultIdentity}`, outcome,
        identityOutcome: outcome === 'error' ? 'error' : outcome === 'unavailable' ? 'condition-unavailable' : 'condition-miss',
        definitionRevision: entry.rule.definitionRevision, actionId: entry.id, agentId: context.agent?.id }) } catch {}
    }
    if ([...frame.decisions.values()].some(decision => decision.outcome === 'error')) throw new Error('persona condition evaluation failed; keeping previous contribution')
    const prompt = getService<Context['systemPrompt']>(ctx, 'systemPrompt')!
    const plan: PersonaPlan = planPersonaActions(selected, context, prompt, options.persona, options.variableStore, warnOnce, preview)
    if (!preview) plan.instructionsObservations = entries.filter(entry => entry.action.retiredFields?.includes('instructionsMaxBytes')).map(entry => {
      const outcome = frame.actionOutcomes.get(entry) ?? 'miss'
      return { moduleId: entry.sourceModuleId, ruleId: entry.rule.id, channel: 'persona:instructions',
        outcome: outcome === 'hit' ? 'unavailable' : outcome,
        identityOutcome: outcome === 'hit' ? 'condition-unavailable' : outcome === 'error' ? 'error' : 'condition-miss',
        definitionRevision: entry.rule.definitionRevision, actionId: entry.id, agentId: context.agent?.id,
        ...(outcome === 'hit' ? { reason: 'persona.instructionsMaxBytes requires the retired early loader; the official instruction limit remains in effect' } : {}) }
    })
    const sections = sectionPolicy(audience)
    const prefix = plan.sections.find(section => section.name === PERSONA_PREFIX) ?? options.persona?.inherited?.(PERSONA_PREFIX)
    if (prefix?.complete === true && sections.complete) throw new TypeError(`persona and rules have multiple complete sections for ${audience}`)
    if ((prefix?.complete === true || sections.complete) && sections.append) {
      throw new TypeError(`persona/rules complete conflicts with sections.append for ${audience}`)
    }
    context.signal?.throwIfAborted()
    return plan
  }
  const prepareSubagentParams = (context: AssembleContext = {}, preview = false) => {
    context = context.agent === undefined ? { agent: options.agent, ...context } : context
    const frame = assemblyFrame(context)
    frame.ignoreSubagentDependency = preview
    const entries = schedule().subagentParams
    const selected = entries.filter(entry => actionMatches(entry, frame))
    frame.ignoreSubagentDependency = false
    const plan: SubagentDepth[] = []
    const conflicts = new Set<string>()
    for (const entry of selected) {
      const action = entry.action
      const previous = plan.find(value => value.tool === action.tool && value.provider === action.provider)
      if (previous !== undefined && previous.maxDepth !== action.maxDepth) conflicts.add(`${action.tool}/${action.provider}`)
      if (previous === undefined) plan.push(Object.freeze({ tool: action.tool, provider: action.provider, maxDepth: action.maxDepth,
        contextOrder: getService<Context['systemPrompt']>(ctx, 'systemPrompt')?.getContextOrder?.('SUBAGENT_DELEGATION') ?? 0 }))
    }
    if (preview && conflicts.size > 0) throw new TypeError(`subagent-params maxDepth conflict for ${[...conflicts].join(', ')}`)
    frame.subagentConflicts = conflicts
    return { values: Object.freeze(plan.filter(entry => !conflicts.has(`${entry.tool}/${entry.provider}`))), observations: preview ? [] : entries.map<RuleOutcomeReport>(entry => {
      const conflict = conflicts.has(`${entry.action.tool}/${entry.action.provider}`)
      const outcome = conflict ? 'unavailable' : frame.actionOutcomes.get(entry) ?? 'miss'
      const status = subagentParamsStatus(ctx, entry.action, context)
      return { moduleId: entry.sourceModuleId, ruleId: entry.rule.id, channel: 'subagent:params', outcome,
        identityOutcome: outcome === 'hit' ? 'matched' : outcome === 'error' ? 'error' : outcome === 'unavailable' ? 'condition-unavailable' : 'condition-miss',
        definitionRevision: entry.rule.definitionRevision, actionId: entry.id, agentId: context.agent?.id,
        ...(outcome === 'unavailable' ? { reason: conflict ? `委派深度 maxDepth conflict: ${entry.action.tool}/${entry.action.provider}` : status.reason } : {}) }
    }) }
  }
  return {
    preparePersona,
    commitPersona,
    prepareSubagentParams,
    dispose() {
      published = undefined
      sectionPolicies.clear()
      releasePersona(persona)
      persona = undefined
    },
  }
}
