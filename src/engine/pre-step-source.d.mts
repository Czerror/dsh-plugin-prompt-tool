import type { Context } from '@deepseek-ai/cordis'
import type { Entry, RuleFrame } from './conditions/evaluation.ts'
import type { PromptConfig, PromptDecision } from './compile/prompt-config.ts'
import type { PromotionTracker } from './compaction-epoch.mjs'

export type PreStepConfigLike = PromptConfig

interface PreStepAction extends Entry {
  kind?: string
  id: string
  sequence?: number
  handler(payload: unknown, next: () => PromptDecision, frame: RuleFrame): PromptDecision | Promise<PromptDecision>
}

export interface PreStepOutcomeReport {
  ruleId: string
  channel: string
  outcome: string
}

export type PreStepOutcomeSink = (report: PreStepOutcomeReport) => void

export interface PreStepPromotion {
  main: PromotionTracker
  withSubagents: PromotionTracker
}

export interface PreStepSource {
  sourceId: string
  configs: readonly PreStepConfigLike[]
  ruleActions?: readonly PreStepAction[]
  ctx: Context
  onOutcome?: PreStepOutcomeSink
  promotion?: PreStepPromotion
}

export interface CreatePreStepSourceOptions {
  sourceId: string
  configs: readonly PreStepConfigLike[]
  ruleActions?: readonly PreStepAction[]
  ctx: Context
  onOutcome?: PreStepOutcomeSink
  promotion?: PreStepPromotion
}

export interface ComposedPreStepSources {
  configs: PreStepConfigLike[]
  ruleActions: PreStepAction[]
  promotion?: PreStepPromotion
  report?: (rule: { id: string } | undefined, channel: string, outcome: string) => void
}

export function createPreStepSource(options: CreatePreStepSourceOptions): PreStepSource
export function promotionOwnerOf(sources: ReadonlyArray<PreStepSource>): PreStepPromotion | undefined
export function composePreStepSources(sources: ReadonlyArray<PreStepSource>): ComposedPreStepSources

export function presetSourceId(id: string): string
