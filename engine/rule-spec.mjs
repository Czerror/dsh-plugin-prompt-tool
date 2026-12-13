import { rulePlanBuilder } from '#rule-engine/compile/rule-plan'
import { ACTION_KINDS } from './actions/index.mjs'
import { ACTION_FIELDS } from './actions/catalog.mjs'
import { compileConditionTree, bindConditions, CONDITIONS, COMPOSITE_OPERATORS } from './conditions/index.mjs'
import { planPromptConfigs, INJECTION_CHANNELS, KNOWN_LAYERS, SESSION_VARIABLES_DISABLED } from './schema.mjs'
import { bindResolver } from './strategies.mjs'
import { WATERFALL_POSITIONS } from './trigger.mjs'
import { expandActionsLenient } from './branch.mjs'
import { record } from './record.mjs'
import { hostControlEditorMeta } from './host-control-catalog.mjs'
import { completeRuleSections, validateActionLinks, validateDeliverySources } from './rules/link-deliveries.mjs'
import { compileActions, rejectMatch, ruleActionExecution } from './rules/compile-actions.mjs'
export { actionAudiences, completeRuleSections, hasSectionAppend, ruleCrossValidation, validateDeliverySources } from './rules/link-deliveries.mjs'
export { injectionConfigSpec, ruleActionExecution } from './rules/compile-actions.mjs'

const RULE_FIELDS = new Set(['id', 'name', 'enabled', 'executionScope', 'layer', 'group', 'groupScope', 'exclusive', 'if', 'then', 'else', 'when', 'do'])
const nonempty = value => typeof value === 'string' && value.trim().length > 0

export function assertRuleId(id) {
  if (!nonempty(id)) throw new TypeError('rule id must be a non-empty string')
  if (id === '.' || id === '..') throw new TypeError(`rule id ${JSON.stringify(id)} must not be a dot directory`)
  const reserved = '/\\\0:*?"<>|'
  for (const char of reserved) if (id.includes(char)) throw new TypeError(`rule id ${JSON.stringify(id)} contains path separators or reserved filename characters`)
  for (let index = 0; index < id.length; index++) if (id.charCodeAt(index) < 0x20) throw new TypeError(`rule id ${JSON.stringify(id)} contains control characters`)
}

export function validateRuleGroups(rules) {
  const groups = new Map()
  for (const rule of rules) {
    if (!nonempty(rule.group) || rule.groupScope === 'cross-module') continue
    const group = groups.get(rule.group) ?? []; group.push(rule); groups.set(rule.group, group)
  }
  for (const [name, group] of groups) {
    if (group.some(rule => rule.exclusive === true) && group.filter(rule => rule.enabled !== false).length > 1) {
      throw new TypeError(`rules: exclusive group ${JSON.stringify(name)} has multiple enabled rules`)
    }
  }
}

export function compileRules(specs, options = {}) {
  return instantiateCompiledRules(compileRulePlan(specs, options), options.promptConfigOptions)
}

function copyDeclarations(specs) {
  try { return structuredClone(specs) }
  catch (error) {
    for (const spec of specs) {
      if (!record(spec)) continue
      for (const { node } of [...expandActionsLenient(spec.then), ...expandActionsLenient(spec.else)]) rejectMatch(spec, node)
    }
    throw error
  }
}

export function compileRulePlan(specs, options = {}, previous) {
  if (!Array.isArray(specs)) throw new TypeError('rules must be an array')
  const builder = rulePlanBuilder(options, previous)
  const variables = structuredClone(options.variables)
  const ids = new Set()
  const pendingConfigs = []
  const moduleId = options.moduleId ?? options.sourceModuleId
  const declarations = previous ? specs : copyDeclarations(specs)
  const rules = declarations.map((spec, index) => {
    if (!record(spec)) throw new TypeError(`rules[${index}] must be an object`)
    const unknown = Object.keys(spec).filter(key => !RULE_FIELDS.has(key))
    if (unknown.length) throw new TypeError(`rules[${index}] unknown fields: ${unknown.join(', ')}`)
    assertRuleId(spec.id)
    if (ids.has(spec.id)) throw new TypeError(`rules: duplicate id ${spec.id}`)
    ids.add(spec.id)
    for (const key of ['enabled', 'exclusive']) if (spec[key] !== undefined && typeof spec[key] !== 'boolean') throw new TypeError(`rule ${spec.id}.${key} must be boolean`)
    for (const key of ['name', 'group']) if (spec[key] !== undefined && typeof spec[key] !== 'string') throw new TypeError(`rule ${spec.id}.${key} must be string`)
    if (spec.groupScope !== undefined && !['module', 'cross-module'].includes(spec.groupScope)) throw new TypeError(`rule ${spec.id}.groupScope must be "module" or "cross-module"`)
    if (spec.executionScope !== undefined && !['agent', 'process'].includes(spec.executionScope)) throw new TypeError(`rule ${spec.id}.executionScope must be agent or process`)
    if (spec.executionScope === 'process' && spec.if !== undefined) throw new TypeError(`rule ${spec.id}: process defaults do not read Agent conditions`)
    if (spec.layer !== undefined && !KNOWN_LAYERS.has(spec.layer)) throw new TypeError(`rule ${spec.id}: unknown layer ${spec.layer}`)
    if (spec.when !== undefined) throw new TypeError(`rule ${spec.id}: "when" 已退役，改用 "if"`)
    if (spec.do !== undefined) throw new TypeError(`rule ${spec.id}: "do" 已退役，改用 "then"`)
    if (!Array.isArray(spec.then) || spec.then.length === 0) throw new TypeError(`rule ${spec.id}.then must be a non-empty array`)
    const sequence = Object.hasOwn(options.configOrder ?? {}, spec.id) ? options.configOrder[spec.id] : index * 10
    if (!Number.isSafeInteger(sequence) || sequence < 0) throw new TypeError(`rule ${spec.id}: invalid configOrder`)
    const revision = Object.hasOwn(options.ruleRevisions ?? {}, spec.id) ? options.ruleRevisions[spec.id] : undefined
    const reusable = builder.lookup(spec, sequence, revision)
    if (reusable) return reusable
    if (previous) spec = copyDeclarations([spec])[0]
    const actions = compileActions(spec, sequence, options, pendingConfigs)
    const conditionTrees = {
      when: spec.if,
      actions: Object.fromEntries(actions.filter(action => action.conditions !== undefined).map(action => [action.id, action.conditions])),
    }
    return {
      id: spec.id, name: spec.name, layer: spec.layer, group: spec.group, groupScope: spec.groupScope ?? 'module', exclusive: spec.exclusive === true, enabled: spec.enabled !== false,
      executionScope: spec.executionScope ?? 'agent',
      sequence, actions, strategyDir: actions.some(action => action.kind === 'inject-text') ? options.promptConfigOptions?.strategyDir : undefined,
      definition: spec, definitionRevision: revision,
      ...(actions.some(action => action.kind === 'inject-text' || action.kind === 'persona')
        ? { variables, variablesEnabled: options.variablesEnabled } : {}),
      conditionTrees, conditionPlan: compileConditionTree(conditionTrees),
    }
  })
  validateRuleGroups(rules)
  for (const audience of ['main', 'subagent']) {
    const complete = completeRuleSections(rules, audience)
    if (complete.length > 1) {
      throw new TypeError(`rules: multiple complete system sections are active for ${audience}: ${complete.join(', ')}`)
    }
  }
  if (pendingConfigs.length) {
    const compiled = planPromptConfigs(pendingConfigs.map(item => item.source), { ...options.promptConfigOptions, ...(moduleId === undefined ? {} : { sourceModuleId: moduleId }) })
    for (const [index, item] of pendingConfigs.entries()) {
      const config = compiled[index]
      Object.assign(config, { sequence: item.sequence, ruleId: item.ruleId, ruleActionId: item.action.id, ruleActionIndex: item.actionIndex })
      if (options.variablesEnabled === false) config[SESSION_VARIABLES_DISABLED] = true
      if (config.strategy === 'context-activation' && options.contextActivationRecursive === true) config.contextActivationRecursive = true
      item.action.compiledConfig = config
    }
  }
  for (const rule of rules) if (!Object.isFrozen(rule)) validateActionLinks(rule)
  validateDeliverySources([{ moduleId, rules }])
  return builder.finish(rules)
}

const programs = new WeakMap()

export function instantiateCompiledRules(rules, promptConfigOptions, previousInstances) {
  const previous = previousInstances && new Map(previousInstances.map(instance => [programs.get(instance)?.actions, instance]))
  return rules.map(rule => {
    const program = programs.get(rule) ?? rule
    const previousInstance = previous?.get(program.actions)
    const retained = promptConfigOptions === undefined || previousInstance?.promptConfigOptions === promptConfigOptions
      ? previousInstance : undefined
    if (retained && programs.get(retained) === program) return retained
    const instance = { ...program, actions: program.actions.map(action => ({ ...action })) }
    instance.promptConfigOptions = promptConfigOptions ?? rule.promptConfigOptions ?? { strategyDir: program.strategyDir }
    for (const action of instance.actions) {
      if (action.kind === 'request-retry') delete action.templateFile
      if (action.compiledConfig !== undefined) {
        const config = { ...action.compiledConfig }
        if (config.layer === 'system-section' || config.layer === 'runtime-context') {
          config.runtimeRegistration = retained?.actions[action.actionIndex].compiledConfig.runtimeRegistration ?? Symbol('text registration')
        }
        config.resolve = bindResolver(config, instance.promptConfigOptions.strategyDir)
        action.compiledConfig = config
      }
    }
    bindRule(instance)
    programs.set(instance, program)
    return instance
  })
}

function bindRule(rule, context) {
  const { when, actions } = bindConditions(rule.conditionPlan, context)
  rule.when = when
  for (const action of rule.actions) action.actionWhen = Object.hasOwn(actions, action.id) ? actions[action.id] : undefined
}

export function rebindConditions(sources, context = {}) {
  if (!Array.isArray(sources)) throw new TypeError('sources must be an array')
  for (const source of sources) {
    for (const rule of source?.rules ?? []) {
      if (!rule.conditionTrees) continue
      rule.conditionPlan ??= compileConditionTree(rule.conditionTrees)
      if (!rule.conditionPlan.dependencies.length) continue
      if (!rule.conditionPlan.dependencies.includes('resolveAction')) {
        bindRule(rule, { ...context, moduleId: source.moduleId })
        continue
      }
      const targets = new Map(rule.actions.filter(action => action.compiledConfig !== undefined)
        .map(action => [action.id, { ...action.compiledConfig, sourceModuleId: source.moduleId }]))
      bindRule(rule, { ...context, moduleId: source.moduleId, resolveAction: id => targets.get(id) })
    }
  }
  return sources
}

export function getRuleEditorMeta() {
  const predicates = Object.entries(CONDITIONS).map(([kind, { example, fields, defaults = {}, options = {}, dependencies = [] }]) =>
    structuredClone({ kind, fields, defaults, options, dependencies, example: { [kind]: example } }))
  for (const kind of COMPOSITE_OPERATORS) {
    const child = { phase: { promoted: false } }
    predicates.push({ kind, example: { [kind]: kind === 'not' ? child : [child] } })
  }
  const actions = Object.keys(ACTION_KINDS).map(kind => {
    const { defaults = {}, options = {}, services, stages, degrade, example: sample } = ACTION_KINDS[kind]
    const example = { kind, ...structuredClone(sample) }
    if (kind === 'inject-text') delete example.config.id
    const execution = ruleActionExecution(example)
    return { kind, example, ...execution, supportsWhen: execution.lifecycle === 'event',
      ...structuredClone({ fields: [...ACTION_FIELDS[kind]], defaults, options, dependencies: services, degrade,
        ...(stages?.length > 1 ? { possibleStages: stages } : {}) }) }
  })
  return { predicates, actions, hostControls: hostControlEditorMeta(), injectionPoints: structuredClone(INJECTION_CHANNELS), composites: [...COMPOSITE_OPERATORS], waterfallPositions: [...WATERFALL_POSITIONS] }
}
