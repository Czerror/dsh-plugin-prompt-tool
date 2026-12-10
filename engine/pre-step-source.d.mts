import type { PromotionTracker } from './compaction-epoch.mjs'

export interface PreStepConfigLike {
  id: string
  layer?: string
  position?: string
  promotion?: string
  audience?: string | null
  modelScope?: string
  dedupe?: string
  texts?: string[]
  params?: Record<string, unknown>
  variables?: Record<string, unknown>
  sequence?: number
  order?: number
  sourceModuleId?: string
  rule?: unknown
  resolve?(input: Record<string, unknown>): unknown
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
  ruleActions?: readonly unknown[]
  ctx: unknown
  onOutcome?: PreStepOutcomeSink
  promotion?: PreStepPromotion
}

export interface CreatePreStepSourceOptions {
  sourceId: string
  configs: readonly PreStepConfigLike[]
  ruleActions?: readonly unknown[]
  ctx: unknown
  onOutcome?: PreStepOutcomeSink
  promotion?: PreStepPromotion
}

export interface ComposedPreStepSources {
  configs: PreStepConfigLike[]
  ruleActions: unknown[]
  promotion?: PreStepPromotion
  report?: (rule: { id: string } | undefined, channel: string, outcome: string) => void
}

export function createPreStepSource(options: CreatePreStepSourceOptions): PreStepSource
export function promotionOwnerOf(sources: ReadonlyArray<PreStepSource>): PreStepPromotion | undefined
export function composePreStepSources(sources: ReadonlyArray<PreStepSource>): ComposedPreStepSources
