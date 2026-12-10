import type { RuleAction, RuleDefinition } from '../shared/rules.ts'
import type { PromptConfigSpec } from './prompt-configs.ts'
import { injectionConfigSpec } from '../../engine/rule-spec.mjs'
import { isBranchNode } from '../../engine/branch.mjs'

export interface RuleInjection {
  rule: RuleDefinition
  action: RuleAction
  config: PromptConfigSpec
}

export function ruleInjections(rules: readonly RuleDefinition[] = []): RuleInjection[] {
  const injections: RuleInjection[] = []
  for (const rule of rules) mapRuleInjections(rule, (config, action) => {
    injections.push({ rule, action, config: injectionConfigSpec(rule, action) as PromptConfigSpec })
    return config
  })
  return injections
}

type InjectionPayload = Omit<PromptConfigSpec, 'id'> & { id?: string | null }

export function mapRuleInjections(rule: RuleDefinition, map: (config: InjectionPayload, action: RuleAction) => InjectionPayload): RuleDefinition {
  const actions = (list: RuleAction[]): RuleAction[] => list.map(action => {
    if (isBranchNode(action)) return {
      ...action, then: actions(action.then as RuleAction[]),
      ...(action.else === undefined ? {} : { else: actions(action.else as RuleAction[]) }),
    }
    return action.kind === 'inject-text' ? { ...action, config: map({ ...action.config as InjectionPayload }, action) } : action
  })
  return { ...rule, then: actions(rule.then), ...(rule.else === undefined ? {} : { else: actions(rule.else) }) }
}
