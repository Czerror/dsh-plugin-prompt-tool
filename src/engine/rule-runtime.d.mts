import type { StandingMountFor } from './conditions/preset.ts'
import type { PromotionPool } from './promotion-pool.mjs'
import type { PreStepPromotion } from './pre-step-source.mjs'
import type { RulePlan } from './compile/rule-definition.ts'
import type { WarnOnce } from './shared.ts'
import type { PromptSection, PromptAssembly, PromptPresentation, AssembleContext } from '@deepseek-ai/dsh-system-prompt'

export interface RuleVariableStore {
  read(moduleId: string, context?: { agent?: unknown; signal?: AbortSignal }): unknown
  readRuntime?(moduleId: string, key: string, context?: { agent?: unknown; signal?: AbortSignal }): string | undefined
  commit(moduleId: string, request: unknown, context?: { agent?: unknown; signal?: AbortSignal }): unknown
  publish(moduleId: string): void
}

export interface RuleManifestCheck {
  read(moduleId: string): boolean | undefined
}

export interface SoulReminderFact { count: number; pendingVersion: string; epoch: number; due: boolean }
export interface RuleSoulReminder { read(moduleId: string, agent: unknown): SoulReminderFact | undefined }

export interface RuleOutcomeReport {
  moduleId?: string
  ruleId: string
  channel: string
  outcome: string
  identityOutcome?: 'matched' | 'target-mismatch' | 'condition-miss' | 'condition-unavailable' | 'error'
  definitionRevision?: string
  actionId?: string
  agentId?: string
  reason?: string
}

export interface RuleSourceLike {
  moduleId: string
  rules: RulePlan
}

export interface MountRuleSourcesOptions {
  externalAssembly?: boolean
  persona?: {
    inherited(name: string): PromptSection | undefined
    suspend?(name: string): (() => void) | undefined
  }
  agent?: unknown
  plugin?: string
  warnOnce?: WarnOnce
  variableStore?: RuleVariableStore
  manifestCheck?: RuleManifestCheck
  soulReminder?: RuleSoulReminder
  standingMountFor?: StandingMountFor
  promotion?: PreStepPromotion
  promotionPool?: PromotionPool
  onOutcome?(report: RuleOutcomeReport): void
}

/** 可归因挂载错误携带 sourceModuleId，原错误保留在 cause。 */
export function mountRuleSources(
  ctx: unknown,
  sources: ReadonlyArray<RuleSourceLike>,
  options?: MountRuleSourcesOptions,
): () => void

export function createRuleRuntime(ctx: unknown, options?: MountRuleSourcesOptions): {
  replace(sources: ReadonlyArray<RuleSourceLike>): void
  prepareAssembly(context?: { agent?: unknown; signal?: AbortSignal; scope?: unknown }): void
  needsProgramRoot(): boolean
  prepareToolSurface(context: AssembleContext): void
  settleToolSurface(assembly: PromptAssembly, context: AssembleContext): Promise<PromptAssembly>
  settlePresentation(assembly: PromptPresentation, context: AssembleContext): Promise<PromptPresentation>
  dispose(): void
}
