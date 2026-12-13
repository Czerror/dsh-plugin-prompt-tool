import type { Fields, ConditionInput, Predicate } from '../compile/condition-tree.ts'
import type { ConditionContext } from './index.ts'
import { createEpochPromotion, type EpochPromotionOptions } from '../compaction-epoch.mjs'
import { parsePromoteOn } from '../shared.ts'
import { agentOf } from './subject.ts'
import { optionalBoolean } from './values.ts'

export function createPhasePredicate(options: Fields & EpochPromotionOptions & Pick<ConditionContext, 'promotionPool'> = {}) {
  const promoteEvents = options.promoteEvents ?? parsePromoteOn('predicates', options.promoteOn)
  if (!Array.isArray(promoteEvents) || promoteEvents.some((type) => typeof type !== 'string')) {
    throw new TypeError('predicates: promoteEvents must be an array of event type strings')
  }
  const subscribe = optionalBoolean(options.subscribe, 'subscribe', true)
  if (options.maxPromoteSteps !== undefined && (typeof options.maxPromoteSteps !== 'number' || !Number.isSafeInteger(options.maxPromoteSteps) || options.maxPromoteSteps <= 0)) {
    throw new TypeError('predicates: maxPromoteSteps must be a positive safe integer')
  }
  const trackerOptions = {
    includeSubagents: options.includeSubagents === true,
    promoteGate: options.promoteGate === true,
    promoteAfterFirstResponse: options.promoteAfterFirstResponse === true,
    promoteAfterFirstTool: optionalBoolean(options.promoteAfterFirstTool, 'promoteAfterFirstTool', false),
    maxPromoteSteps: options.maxPromoteSteps,
    reasoningPattern: options.reasoningPattern,
    reasoningNegativePattern: options.reasoningNegativePattern,
    reasoningFlags: options.reasoningFlags,
  }
  const pooled = subscribe ? options.promotionPool : undefined
  const tracker = pooled === undefined ? createEpochPromotion(promoteEvents, trackerOptions) : pooled.tracker(promoteEvents, trackerOptions)
  const compacted = optionalBoolean(options.compacted, 'compacted', undefined)
  const promotedOption = options.promoted
  if (promotedOption !== undefined && promotedOption !== true && promotedOption !== false && promotedOption !== 'ignore') {
    throw new TypeError("predicates: phase promoted must be true, false or 'ignore'")
  }
  if (promotedOption === 'ignore' && compacted === undefined) {
    throw new TypeError("predicates: phase promoted 'ignore' needs compacted — 否则该判定恒真")
  }
  const predicate: Predicate = (payload: ConditionInput) => {
    const status = (subscribe ? tracker : createEpochPromotion(promoteEvents, trackerOptions))
      .status(agentOf(payload))
    if (compacted !== undefined && (status.boundary >= 0) !== compacted) return false
    if (promotedOption === 'ignore') return true
    return status.promoted === (promotedOption ?? true)
  }
  predicate.kind = 'phase'
  if (subscribe && pooled === undefined) predicate.observe = (session, event) => tracker.observe(session, event)
  return predicate
}
