import { audienceOf, intersectAudiences, isAudience } from './audience.mjs'
import { conjunction, expandActionsLenient } from './branch.mjs'
import { isFixedRegistration } from '#rule-engine/compile/execution-point'
import { record } from './record.mjs'
import { CONTEXT_ACTIVATION_STRATEGY } from './strategy-ids.mjs'

function targetAudiences(action, ruleLayer) {
  if (action.kind === 'persona') return isAudience(action.audience) ? new Set([action.audience]) : undefined
  if (action.kind !== 'inject-text') return undefined
  const config = record(action.config) ? action.config : undefined
  if (!isFixedRegistration(config, ruleLayer)) return undefined
  const raw = config.audience
  return isAudience(raw) ? new Set([raw]) : undefined
}

function hasContextActivation(expanded) {
  return expanded.some(({ node }) => node.kind === 'inject-text'
    && record(node.config)
    && node.config.strategy === CONTEXT_ACTIVATION_STRATEGY)
}

export function ruleFacts(rule) {
  if (!record(rule)) return { audiences: undefined, contextActivation: false }
  const expanded = [
    ...expandActionsLenient(rule.then, { bypass: false }),
    ...expandActionsLenient(rule.else, {
      outer: rule.if === undefined ? [] : [{ not: rule.if }],
      bypass: true,
    }),
  ]
  const when = audienceOf(rule.if)
  if (expanded.length === 0) return { audiences: when, contextActivation: false }
  let audiences
  for (const { node, conditions, bypass } of expanded) {
    const conditioned = intersectAudiences(bypass ? undefined : when, audienceOf(conjunction(conditions)))
    const effective = intersectAudiences(conditioned, targetAudiences(node, rule.layer))
    if (effective === undefined) {
      audiences = undefined
      break
    }
    audiences ??= new Set()
    for (const audience of effective) audiences.add(audience)
  }
  return { audiences, contextActivation: hasContextActivation(expanded) }
}
