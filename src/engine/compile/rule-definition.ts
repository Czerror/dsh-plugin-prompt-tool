import type { ConditionPlan, Predicate } from './condition-tree.ts'
import type { PromptConfig } from './prompt-config.ts'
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
  task?: string
  trigger?: 'turn-end' | 'interval'
  inputVariable?: string
  outputVariable?: string
  assistedInputTarget?: number
  execution: RuleExecutionPoint
  channelOrder: number
  waterfallPosition: string
  actionIndex: number
  compiledConfig?: PromptConfig
  deliveryActionId?: string
  actionWhen?: Predicate
  bypassRuleWhen?: boolean
  conditions?: unknown
  branchPath: Array<string | number>
  allow?: string[]
  deny?: string[]
  discovery?: { kind: string; tool?: string; key?: string; releaseIdle?: boolean }
  [key: string]: unknown
}

export interface CompiledRule {
  id: string
  readonly definition: Readonly<RuleDefinition>
  readonly definitionRevision?: string
  readonly executionScope: 'agent' | 'process'
  moduleName?: string
  name?: string
  layer?: string
  enabled: boolean
  exclusive: boolean
  sequence: number
  group?: string
  groupScope?: 'module' | 'cross-module'
  strategyDir?: string
  promptConfigOptions?: PromptConfigCompileOptions
  conditionTrees: { when?: unknown; actions: Record<string, unknown> }
  conditionPlan: ConditionPlan
  when?: Predicate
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
  moduleName?: string
  ruleRevisions?: Record<string, string>
  sourceModuleId?: string
  configOrder?: Record<string, number>
  variables?: Record<string, string>
  variablesEnabled?: boolean
  contextActivationRecursive?: boolean
  promptConfigOptions?: PromptConfigCompileOptions
  ctx?: unknown
}

export type RulePlan = readonly CompiledRule[]

export function assertRuleId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !id.trim()) throw new TypeError('rule id must be a non-empty string')
  if (id === '.' || id === '..') throw new TypeError(`rule id ${JSON.stringify(id)} must not be a dot directory`)
  const reserved = '/\\\0:*?"<>|'
  for (const char of reserved) if (id.includes(char)) throw new TypeError(`rule id ${JSON.stringify(id)} contains path separators or reserved filename characters`)
  for (let index = 0; index < id.length; index++) if (id.charCodeAt(index) < 0x20) throw new TypeError(`rule id ${JSON.stringify(id)} contains control characters`)
}
