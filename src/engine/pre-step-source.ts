import type { Context } from '@deepseek-ai/cordis'
import type { Entry, RuleFrame } from './conditions/evaluation.ts'
import type { PromptConfig, PromptDecision } from './compile/prompt-config.ts'
import type { PromotionTracker } from './compaction-epoch.ts'
import { record as isRecord } from './registry/definitions.ts'

export type PreStepConfigLike = PromptConfig

export interface PreStepAction extends Entry {
  moduleId?: string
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

export type CreatePreStepSourceOptions = PreStepSource

export interface ComposedPreStepSources {
  configs: PreStepConfigLike[]
  ruleActions: PreStepAction[]
  promotion?: PreStepPromotion
  report?: (rule: { id: string } | undefined, channel: string, outcome: string) => void
}

export const moduleSourceId = (moduleId: string) => `module:${moduleId}`
export const presetSourceId = (id: string) => `preset:${id}`

export function createPreStepSource(options: CreatePreStepSourceOptions): PreStepSource {
  if (!isRecord(options)) throw new TypeError('pre-step source options must be an object')
  const { sourceId, configs, ruleActions, ctx, onOutcome, promotion } = options
  if (typeof sourceId !== 'string' || sourceId.length === 0) {
    throw new TypeError('pre-step source requires a non-empty sourceId')
  }
  if (ctx === undefined || ctx === null) throw new TypeError(`pre-step source ${sourceId} requires a ctx`)
  if (!Array.isArray(configs)) throw new TypeError(`pre-step source ${sourceId}.configs must be an array`)
  if (ruleActions !== undefined && !Array.isArray(ruleActions)) {
    throw new TypeError(`pre-step source ${sourceId}.ruleActions must be an array when present`)
  }
  if (onOutcome !== undefined && typeof onOutcome !== 'function') {
    throw new TypeError(`pre-step source ${sourceId}.onOutcome must be a function when present`)
  }
  if (promotion !== undefined && (!isRecord(promotion) || !isRecord(promotion.main) || !isRecord(promotion.withSubagents))) {
    throw new TypeError(`pre-step source ${sourceId}.promotion must be a { main, withSubagents } pair when present`)
  }
  const bound = configs.map((config: PromptConfig, index): PromptConfig => {
    if (!isRecord(config)) throw new TypeError(`pre-step source ${sourceId}.configs[${index}] must be an object`)
    const resolve = config.resolve
    return {
      ...config,
      ...(typeof resolve !== 'function' ? {} : {
        resolve: input => resolve({ ...input, ctx }),
      }),
    }
  })
  return {
    sourceId,
    configs: bound,
    ...(ruleActions === undefined ? {} : { ruleActions: [...ruleActions] }),
    ctx,
    ...(onOutcome === undefined ? {} : { onOutcome }),
    ...(promotion === undefined ? {} : { promotion }),
  }
}

export function promotionOwnerOf(sources: readonly PreStepSource[]) {
  let owner: PreStepPromotion | undefined
  for (const { promotion } of sources) {
    if (promotion === undefined) continue
    if (owner && owner !== promotion) throw new TypeError('pre-step sources must share one promotion owner')
    owner = promotion
  }
  return owner
}

export function composePreStepSources(sources: readonly PreStepSource[]): ComposedPreStepSources {
  if (!Array.isArray(sources)) throw new TypeError('pre-step sources must be an array')
  if (sources.length === 0) return { configs: [], ruleActions: [] }
  const configs: PreStepConfigLike[] = []
  const ruleActions: PreStepAction[] = []
  const sinks = new Map<object, PreStepOutcomeSink>()
  const collect = (entry: Entry, sink?: PreStepOutcomeSink) => {
    if (!isRecord(entry) || !isRecord(entry.rule) || typeof sink !== 'function' || sinks.has(entry.rule)) return
    sinks.set(entry.rule, sink)
  }
  const append = (source: PreStepSource) => {
    if (!isRecord(source) || typeof source.sourceId !== 'string' || !Array.isArray(source.configs)) {
      throw new TypeError('pre-step sources must be objects created by createPreStepSource')
    }
    for (const config of source.configs) {
      configs.push(config)
      if (source.onOutcome) collect(config, source.onOutcome)
    }
    for (const action of source.ruleActions ?? []) {
      ruleActions.push(action)
      if (source.onOutcome) collect(action, source.onOutcome)
    }
  }
  for (const source of sources) append(source)
  const promotion = promotionOwnerOf(sources)
  if ((configs.length || ruleActions.length) && promotion === undefined) {
    throw new TypeError('pre-step sources need one promotion owner before batch execution')
  }
  const report: ComposedPreStepSources['report'] = sinks.size === 0
    ? undefined
    : (rule, channel, outcome) => {
      if (rule !== undefined) sinks.get(rule)?.({ ruleId: rule.id, channel, outcome })
    }
  return {
    configs,
    ruleActions,
    ...(promotion === undefined ? {} : { promotion }),
    ...(report === undefined ? {} : { report }),
  }
}
