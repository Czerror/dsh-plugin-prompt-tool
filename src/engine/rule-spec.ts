import type { CompiledRule, CompileRulesOptions, RuleDefinition, RulePlan, PromptConfigCompileOptions, RuleEditorMeta } from './rules/editor-types.ts'
import type { ConditionContext } from './conditions/index.ts'
import type { PendingConfig } from './rules/compile-actions.ts'
import { AUDIENCE_ALL } from './audience.ts'
export type * from './rules/editor-types.ts'
import { rulePlanBuilder } from './compile/rule-plan.ts'
import { ACTION_KINDS } from './actions/index.ts'
import { ACTION_FIELDS } from './actions/catalog.ts'
import { compileConditionTree, bindConditions, CONDITIONS, COMPOSITE_OPERATORS } from './conditions/index.ts'
import { planPromptConfigs, INJECTION_CHANNELS, KNOWN_LAYERS, SESSION_VARIABLES_DISABLED } from './schema.ts'
import { bindResolver } from './actions/content.ts'
import { WATERFALL_POSITIONS } from './trigger.ts'
import { expandActionsLenient } from './branch.ts'
import { record } from './registry/definitions.ts'
import { hostControlEditorMeta } from './host-control-catalog.mjs'
import { completeRuleSections, validateActionLinks, validateDeliverySources } from './rules/link-deliveries.ts'
import { compileActions, rejectMatch, ruleActionExecution } from './rules/compile-actions.ts'
export { actionAudiences, completeRuleSections, hasSectionAppend, ruleCrossValidation, validateDeliverySources } from './rules/link-deliveries.ts'
export { injectionConfigSpec, ruleActionExecution } from './rules/compile-actions.ts'

const RULE_FIELDS = new Set(['id', 'name', 'enabled', 'executionScope', 'layer', 'group', 'groupScope', 'exclusive', 'if', 'then', 'else', 'when', 'do'])
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0

export function assertRuleId(id: unknown): asserts id is string {
  if (!nonempty(id)) throw new TypeError('rule id must be a non-empty string')
  if (id === '.' || id === '..') throw new TypeError(`rule id ${JSON.stringify(id)} must not be a dot directory`)
  const reserved = '/\\\0:*?"<>|'
  for (const char of reserved) if (id.includes(char)) throw new TypeError(`rule id ${JSON.stringify(id)} contains path separators or reserved filename characters`)
  for (let index = 0; index < id.length; index++) if (id.charCodeAt(index) < 0x20) throw new TypeError(`rule id ${JSON.stringify(id)} contains control characters`)
}

export function validateRuleGroups(rules: RulePlan) {
  const groups = new Map<string, CompiledRule[]>()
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

export function compileRules(specs: readonly unknown[], options: CompileRulesOptions = {}) {
  return instantiateCompiledRules(compileRulePlan(specs, options), options.promptConfigOptions)
}

function copyDeclarations<T>(specs: readonly T[]) {
  try { return structuredClone(specs) }
  catch (error) {
    for (const spec of specs) {
      if (!record(spec)) continue
      for (const { node } of [...expandActionsLenient(spec.then), ...expandActionsLenient(spec.else)]) rejectMatch(spec, node)
    }
    throw error
  }
}

export function compileRulePlan(specs: readonly unknown[], options: CompileRulesOptions = {}, previous?: RulePlan): RulePlan {
  if (!Array.isArray(specs)) throw new TypeError('rules must be an array')
  const builder = rulePlanBuilder(options, previous)
  const variables = structuredClone(options.variables)
  const ids = new Set<string>()
  const pendingConfigs: PendingConfig[] = []
  const moduleId = options.moduleId ?? options.sourceModuleId
  const declarations: readonly unknown[] = previous ? specs : copyDeclarations(specs)
  const rules = declarations.map((spec, index): CompiledRule => {
    if (!record(spec)) throw new TypeError(`rules[${index}] must be an object`)
    const unknown = Object.keys(spec).filter(key => !RULE_FIELDS.has(key))
    if (unknown.length) throw new TypeError(`rules[${index}] unknown fields: ${unknown.join(', ')}`)
    assertRuleId(spec.id)
    if (ids.has(spec.id)) throw new TypeError(`rules: duplicate id ${spec.id}`)
    ids.add(spec.id)
    for (const key of ['enabled', 'exclusive']) if (spec[key] !== undefined && typeof spec[key] !== 'boolean') throw new TypeError(`rule ${spec.id}.${key} must be boolean`)
    for (const key of ['name', 'group']) if (spec[key] !== undefined && typeof spec[key] !== 'string') throw new TypeError(`rule ${spec.id}.${key} must be string`)
    if (spec.groupScope !== undefined && spec.groupScope !== 'module' && spec.groupScope !== 'cross-module') throw new TypeError(`rule ${spec.id}.groupScope must be "module" or "cross-module"`)
    if (spec.executionScope !== undefined && spec.executionScope !== 'agent' && spec.executionScope !== 'process') throw new TypeError(`rule ${spec.id}.executionScope must be agent or process`)
    if (spec.executionScope === 'process' && spec.if !== undefined) throw new TypeError(`rule ${spec.id}: process defaults do not read Agent conditions`)
    if (spec.layer !== undefined && (typeof spec.layer !== 'string' || !KNOWN_LAYERS.has(spec.layer))) throw new TypeError(`rule ${spec.id}: unknown layer ${spec.layer}`)
    if (spec.when !== undefined) throw new TypeError(`rule ${spec.id}: "when" 已退役，改用 "if"`)
    if (spec.do !== undefined) throw new TypeError(`rule ${spec.id}: "do" 已退役，改用 "then"`)
    if (!Array.isArray(spec.then) || spec.then.length === 0) throw new TypeError(`rule ${spec.id}.then must be a non-empty array`)
    const sequence = options.configOrder && Object.hasOwn(options.configOrder, spec.id) ? options.configOrder[spec.id]! : index * 10
    if (!Number.isSafeInteger(sequence) || sequence < 0) throw new TypeError(`rule ${spec.id}: invalid configOrder`)
    const revision = options.ruleRevisions && Object.hasOwn(options.ruleRevisions, spec.id) ? options.ruleRevisions[spec.id] : undefined
    const definition = spec as RuleDefinition & Record<string, unknown>
    const reusable = builder.lookup(definition, sequence, revision)
    if (reusable) return reusable
    const rule = previous ? copyDeclarations([definition])[0]! : definition
    const actions = compileActions(rule, sequence, options, pendingConfigs)
    const conditionTrees = {
      when: rule.if,
      actions: Object.fromEntries(actions.filter(action => action.conditions !== undefined).map(action => [action.id, action.conditions])),
    }
    return {
      id: rule.id, name: rule.name, layer: rule.layer, group: rule.group, groupScope: rule.groupScope ?? 'module', exclusive: rule.exclusive === true, enabled: rule.enabled !== false,
      executionScope: rule.executionScope ?? 'agent',
      sequence, actions, strategyDir: actions.some(action => action.kind === 'inject-text') ? options.promptConfigOptions?.strategyDir : undefined,
      definition: rule, definitionRevision: revision,
      ...(actions.some(action => action.kind === 'inject-text' || action.kind === 'persona')
        ? { variables, variablesEnabled: options.variablesEnabled } : {}),
      conditionTrees, conditionPlan: compileConditionTree(conditionTrees),
    }
  })
  validateRuleGroups(rules)
  for (const audience of AUDIENCE_ALL) {
    const complete = completeRuleSections(rules, audience)
    if (complete.length > 1) {
      throw new TypeError(`rules: multiple complete system sections are active for ${audience}: ${complete.join(', ')}`)
    }
  }
  if (pendingConfigs.length) {
    const compiled = planPromptConfigs(pendingConfigs.map(item => item.source), { ...options.promptConfigOptions, ...(moduleId === undefined ? {} : { sourceModuleId: moduleId }) })
    for (const [index, item] of pendingConfigs.entries()) {
      const config = compiled[index]!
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

const programs = new WeakMap<CompiledRule, CompiledRule>()

export function instantiateCompiledRules(rules: RulePlan, promptConfigOptions?: PromptConfigCompileOptions, previousInstances?: RulePlan): CompiledRule[] {
  const previous = previousInstances && new Map(previousInstances.map(instance => [programs.get(instance)?.actions, instance]))
  return rules.map(rule => {
    const program = programs.get(rule) ?? rule
    const previousInstance = previous?.get(program.actions)
    const retained = promptConfigOptions === undefined || previousInstance?.promptConfigOptions === promptConfigOptions
      ? previousInstance : undefined
    if (retained && programs.get(retained) === program) return retained
    const instance: CompiledRule = { ...program, actions: program.actions.map(action => ({ ...action })) }
    instance.promptConfigOptions = promptConfigOptions ?? rule.promptConfigOptions ?? { strategyDir: program.strategyDir }
    for (const action of instance.actions) {
      if (action.kind === 'request-retry') delete action.templateFile
      if (action.compiledConfig !== undefined) {
        const config = { ...action.compiledConfig }
        if (config.layer === 'system-section' || config.layer === 'runtime-context') {
          config.runtimeRegistration = retained?.actions[action.actionIndex]!.compiledConfig!.runtimeRegistration ?? Symbol('text registration')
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

function bindRule(rule: CompiledRule, context?: ConditionContext) {
  const { when, actions } = bindConditions(rule.conditionPlan, context)
  rule.when = when
  for (const action of rule.actions) action.actionWhen = Object.hasOwn(actions, action.id) ? actions[action.id] : undefined
}

export function rebindConditions<T extends readonly {moduleId?: string; rules: RulePlan}[]>(sources: T, context: ConditionContext = {}): T {
  if (!Array.isArray(sources)) throw new TypeError('sources must be an array')
  for (const source of sources as readonly {moduleId?: string; rules: RulePlan}[]) {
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

export function getRuleEditorMeta(): RuleEditorMeta {
  const predicates: RuleEditorMeta['predicates'] = Object.entries(CONDITIONS).map(([kind, { example, fields, defaults = {}, options = {}, dependencies = [] }]) =>
    structuredClone({ kind, fields: [...fields], defaults, options: options as Record<string, string[]>, dependencies, example: { [kind]: example } }))
  for (const kind of COMPOSITE_OPERATORS) {
    const child = { phase: { promoted: false } }
    predicates.push({ kind, example: { [kind]: kind === 'not' ? child : [child] } })
  }
  const actions = Object.keys(ACTION_KINDS).map(kind => {
    const { defaults = {}, options = {}, services, stages, degrade, example: sample } = ACTION_KINDS[kind]!
    const example: Record<string, unknown> & {kind: string} = { kind, ...structuredClone(sample) }
    if (kind === 'inject-text' && record(example.config)) delete example.config.id
    const execution = ruleActionExecution(example)
    return { kind, example, ...execution, supportsWhen: execution.lifecycle === 'event',
      ...structuredClone({ fields: [...ACTION_FIELDS[kind]!], defaults, options, dependencies: services, degrade,
        ...(stages && stages.length > 1 ? { possibleStages: stages } : {}) }) }
  })
  return { predicates, actions, hostControls: hostControlEditorMeta() as RuleEditorMeta['hostControls'], injectionPoints: structuredClone(INJECTION_CHANNELS), composites: [...COMPOSITE_OPERATORS], waterfallPositions: [...WATERFALL_POSITIONS] }
}
