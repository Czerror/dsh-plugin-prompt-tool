import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ModuleVariableRevisions } from '../../shared/module-variables.ts'
import type { CompiledRule } from './rule-definition.ts'

export interface ActivationSettings {
  scan: 'batch' | 'history'
  scanDepth?: number
  tokenBudget?: number
  budgetGroup?: number
  ignoreBudget?: boolean
  scanVariables?: string[]
  selective?: boolean
  probability?: number
  useProbability?: boolean
  selectionGroup?: string
  groupOverride?: boolean
  groupWeight?: number
  useGroupScoring?: boolean
  sticky?: number
  cooldown?: number
  delay?: number
  excludeRecursion?: boolean
  preventRecursion?: boolean
  delayUntilRecursion?: boolean | number
}

export interface MemoryContextOptions {
  includeLearning?: boolean
  ruleId?: string
  actionId?: string
}

export interface PromptParams extends Record<string, unknown> {
  activation?: ActivationSettings
  keys?: string[]
  secondaryKeys?: string[]
  caseSensitive?: boolean
  wholeWords?: boolean
  useRegex?: boolean
  wordBoundary?: 'ascii-token' | 'unicode'
  selectiveLogic?: 'AND_ANY' | 'AND_ALL' | 'NOT_ANY' | 'NOT_ALL'
  constant?: boolean
  templateEvaluation?: boolean
  includeLearning?: boolean
  complete?: boolean
  suppressRuntimeContext?: boolean
  contextName?: string
  sectionName?: string
  action?: string
}

export interface VariableContext {
  agent?: Agent
  signal?: AbortSignal
}

type VariableScope = 'global' | 'module' | 'session'
export interface VariableSnapshot {
  enabled?: boolean
  module: Record<string, string>
  moduleRefs?: ReadonlyMap<string, unknown>
  global: Record<string, string>
  effective?: Record<string, string>
  session?: Record<string, string>
  revisions: Partial<ModuleVariableRevisions> & { session?: string | null }
  assertCurrent?(context: VariableContext): void
}
export interface CommitResult { publicationPending?: boolean; persisted?: boolean }
export interface VariableAdapter {
  read(id: string, context?: VariableContext): VariableSnapshot
  readRuntime?(id: string, key: string, context?: VariableContext): string | undefined
  commit(id: string, request: { scope: VariableScope; changes: Record<string, string>; expectedRevisions: VariableSnapshot['revisions'] }, context?: VariableContext): CommitResult | Promise<CommitResult>
  publish(id: string): void
}

export interface PromptMessage {
  id?: string
  role?: string
  content?: readonly unknown[]
  source?: { kind?: string; plugin?: string; form?: string; summary?: string; memoryReminder?: unknown; memoryDelivery?: unknown }
}

export interface PromptDecision { kind: string; messages?: PromptMessage[] }
export interface ResolvedPrompt extends PromptMessage {
  text?: string
  variables?: Record<string, unknown>
}

export interface PromptFrame extends VariableContext {
  ctx: Context
  session?: Agent['session']
  decision: PromptDecision
  messages: PromptMessage[]
  toolCatalogNames?: ReadonlySet<string> | null
  contextActivationSelected?: boolean
}
export type PromptResolver = (context: PromptFrame) => ResolvedPrompt | null | undefined | Promise<ResolvedPrompt | null | undefined>

export interface PromptConfig extends Record<string, unknown> {
  id: string
  name: string
  enabled: boolean
  layer: string
  strategy: string
  configKind?: string
  group?: string
  exclusive: boolean
  order: number
  sequence?: number
  role: string
  fill?: string
  position: string
  dedupe: string
  promotion: string
  audience?: string | null
  modelScope: string
  sourceKind?: string
  form: string
  summary: string
  identity?: { field: 'plugin'; value: string }
  text?: string
  texts: string[]
  mergeMode: string
  variables: Record<string, string>
  params: PromptParams
  rule?: CompiledRule
  ruleId?: string
  ruleActionId?: string
  deliveryActionId?: string
  ruleActionIndex?: number
  linkedDelivery?: boolean
  moduleId?: string
  toolCatalogSource?: { allow: readonly string[]; deny?: readonly string[]; discovery?: { kind: string } }
  runtimePoint?: { waterfallPosition?: string }
  runtimeRegistration?: symbol
  variableStore?: VariableAdapter
  contextActivationRecursive?: boolean
  variablesDisabled?: boolean
  resolve?: PromptResolver
}
