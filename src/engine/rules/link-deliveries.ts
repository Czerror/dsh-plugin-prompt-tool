import type { RulePlan, CompiledRule } from '../compile/rule-definition.ts'
import type { PromptConfig } from '../compile/prompt-config.ts'
import type { RuleAudience } from '../audience.ts'
import { textRegistrationName } from '../delivery.ts'
import { isEventInjection } from '../../shared/rules.ts'
import { hasPreStepFilter } from '../actions/pre-step-filter.ts'
import { AUDIENCE_ALL, audienceOf, intersectAudiences } from '../audience.ts'
import { record } from '../registry/definitions.ts'
import { matchesAudience } from '../shared.ts'

function referencedActions(node: unknown, out = new Set<string>()) {
  if (!record(node)) return out
  if (record(node.anchor) && record(node.anchor.after) && typeof node.anchor.after.action === 'string') out.add(node.anchor.after.action)
  for (const key of ['all', 'any', 'notAny']) {
    if (Array.isArray(node[key])) for (const child of node[key]) referencedActions(child, out)
  }
  if (node.not) referencedActions(node.not, out)
  return out
}

export function hasDeliveryContent(config: PromptConfig) {
  return config.strategy !== 'static' || config.texts.length > 0
}

// 合并组使用声明中的首个动作定位，避免条件变化时去重身份随首个命中项变化。
function assignDeliveryIds(rule: CompiledRule) {
  const merged = new Map<string, string>()
  const deliveries = new Map<{ deliveryActionId?: string }, string>()
  for (const action of rule.actions) {
    const config = action.compiledConfig
    if (!config) {
      if (action.kind === 'pre-step-filter' && !hasPreStepFilter(action)) continue
      if (action.waterfallPosition === 'default' && action.execution.stages.includes('pre-step')) merged.clear()
      if (isEventInjection(action.kind) || ((action.kind === 'append-context' || action.kind === 'inbox-prepend') && action.text)
        || (action.kind === 'pre-step-filter' && action.instructionHint)) deliveries.set(action, action.id)
      continue
    }
    if (!hasDeliveryContent(config)) continue
    if (config.layer === 'pre-step') {
      if (config.mergeMode === 'merged' && config.fill !== 'memory-context-changes') {
        if (!merged.has(config.position)) merged.set(config.position, action.id)
        deliveries.set(config, merged.get(config.position)!)
        continue
      }
      merged.delete(config.position)
    } else if (config.layer !== 'turn-stop' && config.layer !== 'subagent-start'
      && !(config.layer === 'subagent-end' && (config.params.action === 'inject-main' || config.params.action === 'inject-main-external'))) continue
    deliveries.set(config, action.id)
  }
  if (new Set(deliveries.values()).size > 1) {
    for (const [delivery, id] of deliveries) delivery.deliveryActionId = id
  }
}

export function validateActionLinks(rule: CompiledRule) {
  assignDeliveryIds(rule)
  if (!rule.conditionPlan.dependencies.includes('resolveAction') && !rule.actions.some(action => action.compiledConfig?.fill === 'tool-catalog')) return
  const actions = new Map(rule.actions.map(action => [action.id, action]))
  const edges = new Map<string, Set<string>>()
  for (const action of rule.actions) {
    const content = action.compiledConfig
    if (content?.fill === 'tool-catalog') {
      const source = actions.get(content.params.action!)
      if (source?.kind !== 'tool-visibility' || !Array.isArray(source.allow)) {
        throw new TypeError(`rule ${rule.id}: tool-catalog action ${action.id} requires a same-rule tool-visibility action with allow`)
      }
      content.toolCatalogSource = { allow: source.allow, deny: source.deny, discovery: source.discovery }
    }
    const refs = referencedActions(action.conditions, referencedActions(rule.conditionTrees.when))
    edges.set(action.id, refs)
    if (refs.size && (content?.dedupe === 'session' || content?.layer === 'runtime-context')) content.linkedDelivery = true
    for (const id of refs) {
      const target = actions.get(id)
      if (target === undefined) throw new TypeError(`rule ${rule.id}: unknown after action ${id}`)
      if (id === action.id) throw new TypeError(`rule ${rule.id}: action ${id} cannot reference itself in after`)
      const config = target.compiledConfig
      if (target.kind !== 'inject-text' || !config || !['pre-step', 'runtime-context', 'turn-stop'].includes(config.layer)
        || config.mergeMode === 'merged') throw new TypeError(`rule ${rule.id}: after action ${id} requires an independently delivered message or runtime-context`)
      config.linkedDelivery = true
    }
  }
  const visiting = new Set<string>(), visited = new Set<string>()
  const visit = (id: string): void => {
    if (visiting.has(id)) throw new TypeError(`rule ${rule.id}: cyclic after action reference at ${id}`)
    if (visited.has(id)) return
    visiting.add(id)
    for (const target of edges.get(id) ?? []) visit(target)
    visiting.delete(id); visited.add(id)
  }
  for (const id of actions.keys()) visit(id)
}

function deliveryIdentity(config: PromptConfig, moduleId?: string) {
  return textRegistrationName({ ...config, moduleId }, 'contextName')
}

export function validateDeliverySources(sources: readonly {moduleId?: string; rules: RulePlan}[]) {
  const names = new Map<string, PromptConfig>()
  for (const source of sources) for (const rule of source.rules) {
    if (rule.enabled === false) continue
    for (const action of rule.actions) {
      if (action.compiledConfig?.layer !== 'runtime-context') continue
      const config = action.compiledConfig
      const name = deliveryIdentity(config, source.moduleId)
      const previous = names.get(name)
      if (previous && (previous.linkedDelivery || config.linkedDelivery)) {
        throw new TypeError(`ambiguous runtime-context delivery identity ${JSON.stringify(name)}`)
      }
      names.set(name, config)
    }
  }
}

export function ruleCrossValidation(rules: RulePlan, moduleId: string) {
  return {
    configIds: rules.flatMap(rule => rule.actions.flatMap(action => action.compiledConfig ? [action.compiledConfig.id] : [])).sort(),
    complete: AUDIENCE_ALL.map(audience => completeRuleSections(rules, audience).length),
    delivery: rules.flatMap(rule => rule.enabled === false ? [] : rule.actions.flatMap(action => {
      const config = action.compiledConfig
      return config?.layer === 'runtime-context'
        ? [[deliveryIdentity(config, moduleId), config.linkedDelivery === true] as [string, boolean]]
        : []
    })).sort(),
  }
}

export function completeRuleSections(rules: RulePlan, audience: RuleAudience) {
  return rules.filter(rule => rule.enabled !== false).flatMap(rule => rule.actions.flatMap(action => {
    const config = action.compiledConfig ?? action.config
    return action.kind === 'inject-text' && record(config) && config.layer === 'system-section' && record(config.params) && config.params.complete === true
      && matchesAudience(config.audience, audience) ? [`${rule.id}/${action.id}`] : []
  }))
}

export function hasSectionAppend(rules: RulePlan, audience: RuleAudience) {
  return rules.some(rule => rule.enabled !== false && rule.actions.some(action => action.kind === 'assembly'
    && record(action.target) && record(action.target.sections) && Array.isArray(action.target.sections.append) && action.target.sections.append.length > 0
    && actionAudiences(rule, action.id).has(audience)))
}

export function actionAudiences(rule: unknown, actionId: string) {
  if (!record(rule) || !Array.isArray(rule.actions)) return new Set(AUDIENCE_ALL)
  const actions: unknown[] = rule.actions
  const action = actions.find((item) => record(item) && item.id === actionId)
  if (!record(action)) return new Set(AUDIENCE_ALL)
  const own = audienceOf(action.conditions)
  const when = action.bypassRuleWhen === true ? undefined : audienceOf(record(rule.conditionTrees) ? rule.conditionTrees.when : undefined)
  if (when === undefined && own === undefined) return new Set(AUDIENCE_ALL)
  if (when === undefined) return new Set(own)
  if (own === undefined) return new Set(when)
  return intersectAudiences(when, own)
}
