import type { RuleExecutionPoint } from './execution-point.ts'
import type { RuleLayer } from '../registry/injection-layers.ts'

export type RuleCondition = Record<string, unknown>

export interface RuleAction extends Record<string, unknown> {
  id: string
  kind: string
  channelOrder?: number
  waterfallPosition?: 'default' | 'outermost'
}

export type RuleNode = RuleAction | RuleBranch
export interface RuleBranch extends Record<string, unknown> {
  kind?: never
  if: RuleCondition
  then: RuleNode[]
  else?: RuleNode[]
}

export interface RuleDefinition {
  id: string
  name?: string
  enabled?: boolean
  executionScope?: 'agent' | 'process'
  layer?: RuleLayer
  group?: string
  groupScope?: 'module' | 'cross-module'
  exclusive?: boolean
  if?: RuleCondition
  then: RuleNode[]
  else?: RuleNode[]
}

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

export type RulePlan = readonly CompiledRule[]
