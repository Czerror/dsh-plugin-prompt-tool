import { actionAudiences, completeRuleSections } from '../rule-spec.mjs'
import { actionMatches } from '../conditions/evaluation.mjs'
import { getService, isDelegated, matchesAudience } from '../shared.mjs'
import { PERSONA_PREFIX, planPersonaActions } from '../actions/persona.mjs'
import { subagentParamsStatus } from '../subagent-params.mjs'

export function assemblyPolicies(ctx, { options, warnOnce, assemblyFrame, schedule, sources }) {
  let persona
  const releasePersona = current => {
    if (current === undefined) return
    for (const off of current.releases.splice(0).reverse()) off()
    for (const restore of current.restores.splice(0).reverse()) restore()
  }
  const installPersona = plan => {
    const current = { plan, releases: [], restores: [] }
    try {
      const prompt = getService(ctx, 'systemPrompt')
      for (const section of plan.sections) {
        const restore = options.persona?.suspend?.(section.name)
        if (restore !== undefined) current.restores.push(restore)
        current.releases.push(prompt.section(section))
      }
      if (plan.suppressRuntimeContext) current.releases.push(prompt.suppressRuntimeContext())
      return current
    } catch (error) {
      try { releasePersona(current) } catch (cleanupError) {
        throw Object.assign(new AggregateError([error, cleanupError], `persona registration and cleanup failed: ${String(error.message)}; ${String(cleanupError.message)}`), { recoveryFailed: true })
      }
      throw error
    }
  }
  const commitPersona = plan => {
    const old = persona?.plan
    if (old?.customPrefix === plan.customPrefix && old?.identityEntries?.length === plan.identityEntries?.length
      && old?.identityEntries?.every((entry, index) => entry === plan.identityEntries[index])
      && old?.suppressRuntimeContext === plan.suppressRuntimeContext && old.sections.length === plan.sections.length
      && old.sections.every((section, index) => ['name', 'text', 'order', 'complete', 'interpolate'].every(key => section[key] === plan.sections[index][key]))) return
    releasePersona(persona)
    persona = undefined
    try { persona = installPersona(plan) }
    catch (error) {
      if (old !== undefined) {
        try { persona = installPersona(old) }
        catch (restoreError) {
          throw Object.assign(new AggregateError([error, restoreError], `persona replacement and recovery failed: ${String(error.message)}; ${String(restoreError.message)}`), { recoveryFailed: true })
        }
      }
      throw error
    }
  }
  const preparePersona = (context = {}, preview = false) => {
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
    const prompt = getService(ctx, 'systemPrompt')
    const plan = planPersonaActions(selected, context, prompt, options.persona, options.variableStore, warnOnce, preview)
    if (!preview) plan.instructionsObservations = entries.filter(entry => entry.action.retiredFields?.includes('instructionsMaxBytes')).map(entry => {
      const outcome = frame.actionOutcomes.get(entry) ?? 'miss'
      return { moduleId: entry.sourceModuleId, ruleId: entry.rule.id, channel: 'persona:instructions',
        outcome: outcome === 'hit' ? 'unavailable' : outcome,
        identityOutcome: outcome === 'hit' ? 'condition-unavailable' : outcome === 'error' ? 'error' : 'condition-miss',
        definitionRevision: entry.rule.definitionRevision, actionId: entry.id, agentId: context.agent?.id,
        ...(outcome === 'hit' ? { reason: 'persona.instructionsMaxBytes requires the retired early loader; the official instruction limit remains in effect' } : {}) }
    })
    const rules = [...sources()].flatMap(record => record.source.rules)
    const complete = completeRuleSections(rules, audience)
    const prefix = plan.sections.find(section => section.name === PERSONA_PREFIX) ?? options.persona?.inherited?.(PERSONA_PREFIX)
    if (prefix?.complete === true && complete.length > 0) throw new TypeError(`persona and rules have multiple complete sections for ${audience}`)
    if (prefix?.complete === true || complete.length > 0) {
      const append = rules.some(rule => rule.enabled !== false && rule.actions.some(action => action.kind === 'assembly'
        && action.target?.sections?.append?.length > 0 && actionAudiences(rule, action.id).has(audience)))
      if (append) throw new TypeError(`persona/rules complete conflicts with sections.append for ${audience}`)
    }
    context.signal?.throwIfAborted()
    return plan
  }
  const prepareSubagentParams = (context = {}, preview = false) => {
    context = context.agent === undefined ? { agent: options.agent, ...context } : context
    const frame = assemblyFrame(context)
    frame.ignoreSubagentDependency = preview
    const entries = schedule().subagentParams
    const selected = entries.filter(entry => actionMatches(entry, frame))
    frame.ignoreSubagentDependency = false
    const plan = []
    const conflicts = new Set()
    for (const entry of selected) {
      const action = entry.action
      const previous = plan.find(value => value.tool === action.tool && value.provider === action.provider)
      if (previous !== undefined && previous.maxDepth !== action.maxDepth) conflicts.add(`${action.tool}/${action.provider}`)
      if (previous === undefined) plan.push(Object.freeze({ tool: action.tool, provider: action.provider, maxDepth: action.maxDepth,
        contextOrder: getService(ctx, 'systemPrompt')?.getContextOrder?.('SUBAGENT_DELEGATION') ?? 0 }))
    }
    if (preview && conflicts.size > 0) throw new TypeError(`subagent-params maxDepth conflict for ${[...conflicts].join(', ')}`)
    frame.subagentConflicts = conflicts
    return { values: Object.freeze(plan.filter(entry => !conflicts.has(`${entry.tool}/${entry.provider}`))), observations: preview ? [] : entries.map(entry => {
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
    dispose() { releasePersona(persona); persona = undefined },
  }
}
