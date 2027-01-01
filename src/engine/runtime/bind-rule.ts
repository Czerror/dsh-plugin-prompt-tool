import type { Context } from '@deepseek-ai/cordis'
import type { AssembleContext } from '@deepseek-ai/dsh-system-prompt'
import type { CompiledRule, CompiledRuleAction } from '../compile/rule-definition.ts'
import type { PromptConfig } from '../compile/prompt-config.ts'
import { ruleLabel } from '../delivery.ts'
import type { BindChannel } from '../actions/shared.ts'
import type { PersonaEntry } from '../actions/persona.ts'
import type { Entry, Rule, RuleFrame } from '../conditions/evaluation.ts'
import type { TurnLimits } from '../execution/turn-limits.ts'
import type { HostControlAgent } from '../host-control-agent.ts'
import type { PreStepAction } from '../pre-step-source.ts'
import type { ResultTextEditPlan } from '../result-text.ts'
import type { MountRuleSourcesOptions } from '../rule-runtime.ts'
import type { WarnOnce } from '../shared.ts'
import type { SubagentParams } from '../subagent-params.ts'
import { withBranchDependencies } from '../../shared/rule-branches.ts'
import { actionFailure } from '../actions/shared.ts'
import { prepareAction } from '../actions/index.ts'
import { supportsTurnLimit } from '../actions/registration.ts'
import { instantiateCompiledRules, rebindConditions } from '../rule-spec.ts'
import { bindResultTextDependencies } from '../result-text.ts'
import { subagentParamsStatus } from '../subagent-params.ts'
import { bindAuxiliaryDispatch } from '../auxiliary-dispatch.ts'
import { promotionSubscriptions } from '../../internal/promotion-subscriptions.ts'

export interface BindingOptions extends MountRuleSourcesOptions {
  plugin: string
  warnOnce: WarnOnce
  hostControls: HostControlAgent
  owners: WeakMap<Rule, string>
}

interface RuleInput { moduleId: string; ruleIndex: number; rule: CompiledRule }

export interface BoundEntry {
  action: CompiledRuleAction
  rule: CompiledRule
  point: CompiledRuleAction['execution'] & { waterfallPosition: string }
  id: string
  kind: string
  ruleId: string
  sequence: number
  sourceModuleId: string
  ruleIndex: number
  ruleActionIndex: number
  actionWhen?: CompiledRuleAction['actionWhen']
  bypassRuleWhen?: boolean
}

export interface DispatchHandler {
  (...payload: unknown[]): unknown
  available?(): boolean
  decide?(...payload: unknown[]): { stop: unknown } | { after(value: unknown): unknown } | undefined
  resultTextPlan?: ResultTextEditPlan
  prepareToolSurface?(context: AssembleContext, candidates?: ReadonlySet<string>): void
}

export interface BoundHandler extends BoundEntry, Pick<Entry, 'takeAssembly'> {
  handler: DispatchHandler
  observe?: ReturnType<typeof observation>
  miss?(frame: RuleFrame): void
}

export interface BoundText extends PromptConfig {
  runtimePoint: BoundEntry['point']
  sourceModuleId: string
  runtimeOrder: number
  runtimeRuleIndex: number
}

export interface RuleContributions {
  handlers: BoundHandler[]
  personas: (BoundEntry & PersonaEntry)[]
  subagentParams: (BoundEntry & { action: SubagentParams })[]
  text: BoundText[]
  configs: PromptConfig[]
  ruleActions: PreStepAction[]
  observers: Pick<CompiledRule, 'id' | 'when'>[]
  hostControls: Map<string, BoundEntry[]>
  budgetKeys: string[]
}

export interface RuleBinding extends RuleContributions {
  input: CompiledRule
  ruleIndex: number
  dispose?(): void
}

export const sourceError = (error: unknown, sourceModuleId?: string) =>
  Object.assign(new Error(actionFailure(error), { cause: error }), { sourceModuleId })

function bindDelegation(rule: CompiledRule & Rule, ctx: Context, agent: AssembleContext['agent']) {
  const requirements = rule.actions.filter((action): action is CompiledRuleAction & SubagentParams =>
    action.execution.stages.includes('subagent-params')).map(withBranchDependencies(rule.actions))
  if (!requirements.length) return
  rule.subagentAvailable = (entry, frame) => requirements.every(({ action, dependent }) =>
    !dependent.has(entry.ruleActionId ?? entry.id)
    || !frame.subagentConflicts?.has(`${action.tool}/${action.provider}`) && subagentParamsStatus(ctx, action,
      frame.args[frame.channel === 'system-prompt/assemble' ? 1 : 0] as AssembleContext, agent).available)
}

function observation(options: BindingOptions, entry: BoundEntry, channel: string) {
  if (!options.onOutcome) return
  return (outcome: string, reason?: string, agentId: string | undefined = options.agent?.id) => {
    try {
      options.onOutcome!({
        moduleId: entry.sourceModuleId, ruleId: entry.rule.id, actionId: entry.id,
        channel, definitionRevision: entry.rule.definitionRevision, agentId, outcome,
        identityOutcome: outcome === 'hit' ? 'matched' : outcome === 'error' ? 'error' : 'target-mismatch',
        ...(reason === undefined ? {} : { reason }),
      })
    } catch {}
  }
}

export function bindRule(ctx: Context, { moduleId, ruleIndex, rule: input }: RuleInput, options: BindingOptions & { ctx: Context; limits: TurnLimits }) {
  const { hostControls, variableStore, warnOnce, plugin, limits } = options
  const releases: Array<() => void> = []
  const binding: RuleBinding = {
    input, ruleIndex, handlers: [], text: [], personas: [], subagentParams: [],
    configs: [], ruleActions: [], hostControls: new Map(), budgetKeys: [],
    dispose() {
      for (const release of releases.splice(0).reverse()) {
        try { release() } catch (error) { warnOnce(`rule ${input.id} release failed: ${actionFailure(error)}`) }
      }
    },
    observers: [],
  }
  try {
    const rule = input.conditionPlan && !Object.hasOwn(input, 'when') ? instantiateCompiledRules([input], undefined, undefined, 'mount')[0]! : input
    options.owners.set(rule, moduleId)
    if (rule.conditionPlan?.dependencies.length) {
      const subscribe = options.promotionPool && rule.conditionPlan.dependencies.includes('promotionPool')
        ? promotionSubscriptions.get(options.promotionPool) : undefined
      rebindConditions([{ moduleId, rules: [rule] }], subscribe ? { ...options, promotionPool: subscribe(releases) } : options)
    }
    const { observers } = binding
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
      if (stages.includes('auxiliary-dispatch')) {
        if (!options.agent) throw new TypeError('辅助模型规则需要实际会话')
        releases.push(bindAuxiliaryDispatch(options.agent, entry))
        continue
      }
      if (stages.includes('persona')) { binding.personas.push(entry); continue }
      if (stages.includes('subagent-params')) { binding.subagentParams.push(entry as BoundEntry & { action: SubagentParams }); continue }
      let budget: ReturnType<TurnLimits['bind']> | undefined
      const identity = [moduleId, rule.id, action.id]
      if (action.maxPerTurn !== undefined && supportsTurnLimit(action.kind)) {
        const key = JSON.stringify([...identity, action.kind])
        budget = limits.bind(key, action.maxPerTurn)
        binding.budgetKeys.push(key)
      }
      const installed: BoundHandler[] = []
      const on: BindChannel = (channel, callback) => {
        if (channel !== point.channel) throw new TypeError(`rule action registered outside ${point.channel}: ${channel}`)
        const handler = callback as DispatchHandler
        const bound: BoundHandler = { ...entry, handler }
        if (action.kind === 'assembly' && budget) bound.takeAssembly = budget.take
        if (stages.includes('request-params')) bound.observe = observation(options, entry, 'request:controls')
        if (handler.resultTextPlan !== undefined) {
          const report = observation(options, entry, 'tool:results')
          handler.resultTextPlan.onUnavailable = (reason, exec) => report?.('unavailable', reason, exec?.agent?.id)
          handler.resultTextPlan.onApplied = exec => report?.('hit', undefined, exec?.agent?.id)
        }
        if (channel === 'agent/pre-step' && (point.waterfallPosition === 'default' || stages.includes('instruction-policy'))) binding.ruleActions.push(bound as PreStepAction)
        else binding.handlers.push(bound)
        installed.push(bound)
        return () => {}
      }
      const ruleNotice = {
        summary: ruleLabel(rule.moduleName || moduleId, rule.name?.trim() || rule.id),
        source: { moduleId, ruleId: rule.id, ...(action.deliveryActionId && { actionId: action.deliveryActionId }) },
      }
      const release = prepareAction(action, { plugin, ruleNotice, warnOnce, budget, on, sectionOwner: identity, agent: options.agent, promptConfigOptions: rule.promptConfigOptions })(ctx)
      if (release?.miss) for (const installedEntry of installed) installedEntry.miss = release.miss
      releases.push(release)
    }
    if (binding.hostControls.size) hostControls.bind(rule, moduleId)
    if (binding.subagentParams.length) bindDelegation(rule, ctx, options.agent)
    if (binding.handlers.some(item => item.point.stages.includes('result-text'))) bindResultTextDependencies(rule, moduleId, options.onOutcome)
    if (!releases.length) binding.dispose = undefined
    return binding
  } catch (error) {
    binding.dispose!()
    throw sourceError(error, moduleId)
  }
}
