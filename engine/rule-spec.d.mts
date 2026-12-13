import type { RuleAudience } from './audience.mjs'
import type { RuleExecutionPoint, ActionStage } from '#rule-engine/compile/execution-point'
import type { RuleDefinition } from '#rule-engine/compile/rule-definition'
export type { RuleAudience, RuleExecutionPoint, ActionStage }
export type { RuleAction, RuleBranch, RuleCondition, RuleDefinition, RuleNode } from '#rule-engine/compile/rule-definition'

export interface CompiledRuleAction {
  id: string
  kind: string
  maxPerTurn?: number
  execution: RuleExecutionPoint
  channelOrder: number
  waterfallPosition: string
  actionIndex: number
  compiledConfig?: Record<string, unknown>
  [key: string]: unknown
}

export interface CompiledRule {
  id: string
  readonly definition: Readonly<RuleDefinition>
  readonly definitionRevision?: string
  readonly executionScope: 'agent' | 'process'
  name?: string
  layer?: string
  enabled: boolean
  exclusive: boolean
  sequence: number
  actions: CompiledRuleAction[]
  [key: string]: unknown
}

export interface PromptConfigCompileOptions {
  templateBaseUrl?: URL
  templateModuleRoot?: URL
  strategyDir?: string
  loadTemplate?: (file: unknown) => unknown
}

export interface CompileRulesOptions {
  moduleId?: string
  ruleRevisions?: Record<string, string>
  sourceModuleId?: string
  configOrder?: Record<string, number>
  variables?: Record<string, string>
  variablesEnabled?: boolean
  contextActivationRecursive?: boolean
  promptConfigOptions?: PromptConfigCompileOptions
  ctx?: unknown
  standingMountFor?: unknown
}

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
  hostControls: Array<{ capability: string; scope: 'agent' | 'process'; channel: string; value: unknown; default: boolean }>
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

/** 非法值抛 `TypeError`。 */
export function assertRuleId(id: unknown): asserts id is string

export type RulePlan = readonly CompiledRule[]
export function compileRulePlan(specs: readonly unknown[], options?: CompileRulesOptions, previous?: RulePlan): RulePlan
export function compileRules(specs: readonly unknown[], options?: CompileRulesOptions): CompiledRule[]
export function ruleCrossValidation(rules: readonly CompiledRule[], moduleId: string): {
  configIds: string[]
  complete: number[]
  delivery: Array<[string, boolean]>
}
/** Only pass previousInstances from the same Agent and module. */
export function instantiateCompiledRules(rules: RulePlan, promptConfigOptions?: PromptConfigCompileOptions, previousInstances?: readonly CompiledRule[]): CompiledRule[]

export function completeRuleSections(rules: readonly unknown[], audience: RuleAudience): string[]
export function hasSectionAppend(rules: RulePlan, audience: RuleAudience): boolean



export function actionAudiences(rule: unknown, actionId: string): Set<RuleAudience>

export function injectionConfigSpec(
  rule: { id: string; layer?: string },
  action: { id: string; kind?: string; config?: unknown },
  options?: { variables?: Record<string, string>; variablesEnabled?: boolean },
): InjectionConfigSpec

export function getRuleEditorMeta(): RuleEditorMeta
