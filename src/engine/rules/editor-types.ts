import type { RuleAudience } from '../audience.ts'
import type { RuleExecutionPoint, ActionStage } from '../compile/execution-point.ts'
export type { CompiledRule, CompiledRuleAction, CompileRulesOptions, PromptConfigCompileOptions, RulePlan } from '../compile/rule-definition.ts'
export type { RuleAudience, RuleExecutionPoint, ActionStage }
export type { RuleAction, RuleBranch, RuleCondition, RuleDefinition, RuleNode } from '../compile/rule-definition.ts'

export interface InjectionConfigSpec {
  id: string
  layer: string
  strategy?: string
  order?: number
  sourceKind?: string
  text?: string
  texts?: string[]
  templateFile?: string
  fill?: string
  variables?: Record<string, string>
  params?: Record<string, unknown>
}

export interface RuleParameterMeta {
  kind: string
  example: Record<string, unknown>
  defaults?: Record<string, unknown>
  options?: Record<string, string[]>
  fields?: string[]
  dependencies?: string[]
}

export interface RuleEditorMeta {
  hostControls: Array<{ capability: string; scope: 'agent' | 'process'; channel: string; value: unknown; default: boolean; fixed?: boolean }>
  injectionPoints: Record<string, { channel: string; phase: string }>
  predicates: RuleParameterMeta[]
  composites: string[]
  actions: Array<RuleParameterMeta & RuleExecutionPoint & {
    supportsWhen: boolean
    degrade: string
    possibleStages?: readonly ActionStage[]
  }>
  waterfallPositions: string[]
}
