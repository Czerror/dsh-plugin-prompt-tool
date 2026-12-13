import { prepareAction } from '../actions/index.mjs'
import { instantiateCompiledRules, rebindConditions } from '../rule-spec.mjs'
import { bindResultTextDependencies } from '../result-text.mjs'
import { subagentParamsStatus } from '../subagent-params.mjs'

export const sourceError = (error, sourceModuleId) =>
  Object.assign(new Error(String(error?.message ?? error), { cause: error }), { sourceModuleId })

function bindDelegation(rule, ctx, agent) {
  const requirements = rule.actions.filter(action => action.execution.stages.includes('subagent-params')).map(action => ({
    action,
    dependent: new Set(rule.actions.filter(candidate =>
      action.branchPath.every((part, index) => candidate.branchPath[index] === part)).map(candidate => candidate.id)),
  }))
  if (!requirements.length) return
  rule.subagentAvailable = (entry, frame) => requirements.every(({ action, dependent }) =>
    !dependent.has(entry.ruleActionId ?? entry.id)
    || !frame.subagentConflicts?.has(`${action.tool}/${action.provider}`) && subagentParamsStatus(ctx, action,
      frame.args[frame.channel === 'system-prompt/assemble' ? 1 : 0], agent).available)
}

function observation(options, entry, channel) {
  if (!options.onOutcome) return
  return (outcome, reason, agentId = options.agent?.id) => {
    try {
      options.onOutcome({
        moduleId: entry.sourceModuleId, ruleId: entry.rule.id, actionId: entry.id,
        channel, definitionRevision: entry.rule.definitionRevision, agentId, outcome,
        identityOutcome: outcome === 'hit' ? 'matched' : outcome === 'error' ? 'error' : 'target-mismatch',
        ...(reason === undefined ? {} : { reason }),
      })
    } catch {}
  }
}

export function bindRule(ctx, { moduleId, ruleIndex, rule: input }, options) {
  const { hostControls, variableStore, warnOnce, plugin, limits } = options
  const releases = []
  const binding = {
    input, ruleIndex, handlers: [], text: [], personas: [], subagentParams: [],
    configs: [], ruleActions: [], hostControls: new Map(), budgetKeys: [],
    dispose() {
      for (const release of releases.splice(0).reverse()) {
        try { release() } catch (error) { warnOnce(`rule ${input.id} release failed: ${String(error?.message ?? error)}`) }
      }
    },
  }
  try {
    const rule = input.conditionPlan && !Object.hasOwn(input, 'when') ? instantiateCompiledRules([input])[0] : input
    options.owners.set(rule, moduleId)
    if (rule.conditionPlan?.dependencies.length) rebindConditions([{ moduleId, rules: [rule] }], options)
    const observers = []
    if (typeof rule.when?.observe === 'function') observers.push(rule)
    for (const action of rule.actions) {
      if (typeof action.actionWhen?.observe === 'function') observers.push({ id: action.id, when: action.actionWhen })
      const point = { ...action.execution, waterfallPosition: action.waterfallPosition }
      const { stages } = point
      if (action.compiledConfig !== undefined) {
        const config = { ...action.compiledConfig, rule, sourceModuleId: moduleId, variableStore,
          group: undefined, exclusive: false, enabled: true, actionWhen: action.actionWhen, bypassRuleWhen: action.bypassRuleWhen,
          runtimePoint: point, runtimeOrder: action.channelOrder, runtimeRuleIndex: ruleIndex }
        if (stages.includes('pre-step')) binding.configs.push(config)
        else binding.text.push(config)
        continue
      }
      const entry = { action, rule, point, id: action.id, kind: action.kind, ruleId: rule.id, sequence: action.channelOrder,
        sourceModuleId: moduleId, ruleIndex, ruleActionIndex: action.actionIndex,
        actionWhen: action.actionWhen, bypassRuleWhen: action.bypassRuleWhen }
      if (stages.includes('host-control')) { hostControls.collect(binding, entry); continue }
      if (stages.includes('persona')) { binding.personas.push(entry); continue }
      if (stages.includes('subagent-params')) { binding.subagentParams.push(entry); continue }
      let budget
      const identity = [moduleId, rule.id, action.id]
      if (action.maxPerTurn !== undefined) {
        const key = JSON.stringify([...identity, action.kind])
        budget = limits.bind(key, action.maxPerTurn)
        binding.budgetKeys.push(key)
      }
      const installed = []
      const on = (channel, handler) => {
        if (channel !== point.channel) throw new TypeError(`rule action registered outside ${point.channel}: ${channel}`)
        const bound = { ...entry, handler }
        if (stages.includes('request-params')) bound.observe = observation(options, entry, 'request:controls')
        if (handler.resultTextPlan !== undefined) {
          const report = observation(options, entry, 'tool:results')
          handler.resultTextPlan.onUnavailable = (reason, exec) => report?.('unavailable', reason, exec?.agent?.id)
          handler.resultTextPlan.onApplied = exec => report?.('hit', undefined, exec?.agent?.id)
        }
        if (channel === 'agent/pre-step' && point.waterfallPosition === 'default') binding.ruleActions.push(bound)
        else binding.handlers.push(bound)
        installed.push(bound)
        return () => {}
      }
      const release = prepareAction(action, { plugin, warnOnce, budget, on, sectionOwner: identity, promptConfigOptions: rule.promptConfigOptions })(ctx)
      if (release?.miss) for (const installedEntry of installed) installedEntry.miss = release.miss
      releases.push(release)
    }
    if (binding.hostControls.size) hostControls.bind(rule, moduleId)
    if (binding.subagentParams.length) bindDelegation(rule, ctx, options.agent)
    if (binding.handlers.some(item => item.point.stages.includes('result-text'))) bindResultTextDependencies(rule, moduleId, options.onOutcome)
    binding.observers = observers
    if (!releases.length) binding.dispose = undefined
    return binding
  } catch (error) {
    binding.dispose()
    throw sourceError(error, moduleId)
  }
}
