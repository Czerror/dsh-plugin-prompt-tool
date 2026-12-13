import { rulePlanBuilder } from '#rule-engine/compile/rule-plan'
import { retryTextOf } from './actions/request-retry.mjs'
import { ACTION_KINDS, actionExecutionPoint, prepareAction, validateActionOptions } from './actions/index.mjs'
import { ACTION_FIELDS } from './actions/catalog.mjs'
import { compileConditionTree, bindConditions, CONDITIONS, COMPOSITE_OPERATORS, FACT_PREDICATE_SUBJECTS, channelFactSubjects, channelTextSubjects } from './conditions/index.mjs'
import { planPromptConfigs, INJECT_CONFIG_FIELDS, INJECTION_CHANNELS, KNOWN_LAYERS, SESSION_VARIABLES_DISABLED, assertLlmCallPatch } from './schema.mjs'
import { bindResolver } from './strategies.mjs'
import { stripDeclaredRefs } from './interpolate.mjs'
import { matchesAudience, validateConfig } from './shared.mjs'
import { WATERFALL_POSITIONS } from './trigger.mjs'
import { eventExecution, injectionExecution, DEFAULT_INJECTION_LAYER } from '#rule-engine/compile/execution-point'
import { conjunction, expandActions, expandActionsLenient } from './branch.mjs'
import { identityOf, textRegistrationName } from './delivery.mjs'
import { AUDIENCE_ALL, audienceOf, intersectAudiences } from './audience.mjs'
import { record } from './record.mjs'
import { hostControlDescriptor, hostControlEditorMeta } from './host-control-catalog.mjs'

const RULE_FIELDS = new Set(['id', 'name', 'enabled', 'executionScope', 'layer', 'group', 'groupScope', 'exclusive', 'if', 'then', 'else', 'when', 'do'])
const nonempty = value => typeof value === 'string' && value.trim().length > 0
const hasSoulCondition = node => node !== null && typeof node === 'object'
  && (Object.hasOwn(node, 'soul') || Object.values(node).some(hasSoulCondition))

const PREPEND_RETIRED = '`prepend` 已取消 — 它是未文档化的注册后门（executor 直读 config.prepend），作用只有「注册到最外层」一档：非 inject-text 动作改用 `waterfallPosition: outermost`；`inject-text` 不接受该字段，没有等价写法'

function conditionSubjects(node, out = []) {
  if (!record(node)) return out
  for (const [key, value] of Object.entries(node)) {
    if (key === 'text' && record(value)) out.push({ predicate: 'text', subject: value.subject })
    else if (Object.hasOwn(FACT_PREDICATE_SUBJECTS, key)) out.push({ predicate: key, subject: FACT_PREDICATE_SUBJECTS[key] })
    else if (key === 'not') conditionSubjects(value, out)
    else if ((key === 'all' || key === 'any' || key === 'notAny') && Array.isArray(value)) {
      for (const child of value) conditionSubjects(child, out)
    }
  }
  return out
}

function referencedActions(node, out = new Set()) {
  if (!record(node)) return out
  if (node.anchor?.after) out.add(node.anchor.after.action)
  for (const key of ['all', 'any', 'notAny']) {
    if (Array.isArray(node[key])) for (const child of node[key]) referencedActions(child, out)
  }
  if (node.not) referencedActions(node.not, out)
  return out
}

function validateActionLinks(rule) {
  if (!rule.conditionPlan.dependencies.includes('resolveAction') && !rule.actions.some(action => action.compiledConfig?.fill === 'tool-catalog')) return
  const actions = new Map(rule.actions.map(action => [action.id, action]))
  const edges = new Map()
  for (const action of rule.actions) {
    const content = action.compiledConfig
    if (content?.fill === 'tool-catalog') {
      const source = actions.get(content.params.action)
      if (source?.kind !== 'tool-visibility' || !Array.isArray(source.allow)) {
        throw new TypeError(`rule ${rule.id}: tool-catalog action ${action.id} requires a same-rule tool-visibility action with allow`)
      }
      content.toolCatalogSource = { allow: source.allow, deny: source.deny, discovery: source.discovery }
    }
    const refs = referencedActions(action.conditions, referencedActions(rule.conditionTrees.when))
    edges.set(action.id, refs)
    if (refs.size && action.compiledConfig) action.compiledConfig.linkedDelivery = true
    for (const id of refs) {
      const target = actions.get(id)
      if (target === undefined) throw new TypeError(`rule ${rule.id}: unknown after action ${id}`)
      if (id === action.id) throw new TypeError(`rule ${rule.id}: action ${id} cannot reference itself in after`)
      const config = target.compiledConfig
      if (target.kind !== 'inject-text' || !['pre-step', 'runtime-context', 'turn-stop'].includes(config?.layer)
        || config.mergeMode === 'merged') throw new TypeError(`rule ${rule.id}: after action ${id} requires an independently delivered message or runtime-context`)
      for (const other of rule.actions) {
        if (other === target || other.compiledConfig === undefined) continue
        const conflict = config.layer === 'runtime-context'
          ? other.compiledConfig.layer === config.layer && textRegistrationName(config, 'contextName') === textRegistrationName(other.compiledConfig, 'contextName')
          : identityOf(config) === identityOf(other.compiledConfig)
        if (conflict) throw new TypeError(`rule ${rule.id}: after action ${id} has an ambiguous delivery identity`)
      }
      config.linkedDelivery = true
    }
  }
  const visiting = new Set(), visited = new Set()
  const visit = id => {
    if (visiting.has(id)) throw new TypeError(`rule ${rule.id}: cyclic after action reference at ${id}`)
    if (visited.has(id)) return
    visiting.add(id)
    for (const target of edges.get(id) ?? []) visit(target)
    visiting.delete(id); visited.add(id)
  }
  for (const id of actions.keys()) visit(id)
}

function deliveryIdentity(config, moduleId) {
  return textRegistrationName({ ...config, sourceModuleId: moduleId }, 'contextName')
}

export function validateDeliverySources(sources) {
  const names = new Map()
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

export function ruleCrossValidation(rules, moduleId) {
  return {
    configIds: rules.flatMap(rule => rule.actions.flatMap(action => action.compiledConfig ? [action.compiledConfig.id] : [])).sort(),
    complete: ['main', 'subagent'].map(audience => completeRuleSections(rules, audience).length),
    delivery: rules.flatMap(rule => rule.enabled === false ? [] : rule.actions.flatMap(action => {
      const config = action.compiledConfig
      return config?.layer === 'runtime-context'
        ? [[deliveryIdentity(config, moduleId), config.linkedDelivery === true]]
        : []
    })).sort(),
  }
}

function assertSubject(predicate, subject, allowed, label) {
  if (subject === undefined) {
    throw new TypeError(`${label}: ${predicate} needs an explicit subject — 省略时判定恒为「缺事实」，规则永不命中`)
  }
  if (!allowed.includes(subject)) {
    throw new TypeError(
      `${label}: ${predicate} subject ${JSON.stringify(subject)} is unavailable at this execution point`
      + ` — 本执行点可用 ${allowed.length > 0 ? allowed.join(', ') : '（无）'}；写死条件不会命中`,
    )
  }
}

export function assertRuleId(id) {
  if (!nonempty(id)) throw new TypeError('rule id must be a non-empty string')
  if (id === '.' || id === '..') throw new TypeError(`rule id ${JSON.stringify(id)} must not be a dot directory`)
  const reserved = '/\\\0:*?"<>|'
  for (const char of reserved) if (id.includes(char)) throw new TypeError(`rule id ${JSON.stringify(id)} contains path separators or reserved filename characters`)
  for (let index = 0; index < id.length; index++) if (id.charCodeAt(index) < 0x20) throw new TypeError(`rule id ${JSON.stringify(id)} contains control characters`)
}

export function injectionConfigSpec(rule, action, options = {}) {
  if (action?.kind !== 'inject-text' || !record(action.config)) throw new TypeError('inject-text config must be an object')
  if (Object.hasOwn(action.config, 'variables')) throw new TypeError('动作 config.variables 已退役；请显式提升为模块 variables，同名不同值须先解决冲突')
  const config = { ...action.config, id: action.config.id ?? `rule:${encodeURIComponent(rule.id)}:${encodeURIComponent(action.id)}`, layer: action.config.layer ?? rule.layer ?? DEFAULT_INJECTION_LAYER }
  const variables = record(options.variables) ? options.variables : {}
  if (options.variablesEnabled === false) {
    const keys = new Set(Object.keys(variables))
    const strip = text => stripDeclaredRefs(text, keys)
    if (config.text !== undefined) config.text = strip(config.text)
    if (Array.isArray(config.texts)) config.texts = config.texts.map(strip)
    if (record(config.params) && typeof config.params.text === 'string') config.params = { ...config.params, text: strip(config.params.text) }
  } else config.variables = { ...variables, ...(record(config.variables) ? config.variables : {}) }
  return config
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

export function completeRuleSections(rules, audience) {
  return rules.filter(rule => rule.enabled !== false).flatMap(rule => rule.actions.flatMap(action => {
    const config = action.compiledConfig ?? action.config
    return action.kind === 'inject-text' && config?.layer === 'system-section' && config.params?.complete === true
      && matchesAudience(config.audience, audience) ? [`${rule.id}/${action.id}`] : []
  }))
}

export function actionAudiences(rule, actionId) {
  const actions = Array.isArray(rule?.actions) ? rule.actions : []
  const action = actions.find((item) => record(item) && item.id === actionId)
  if (action === undefined) return new Set(AUDIENCE_ALL)
  const own = audienceOf(action.conditions)
  const when = action.bypassRuleWhen === true ? undefined : audienceOf(rule?.conditionTrees?.when)
  if (when === undefined && own === undefined) return new Set(AUDIENCE_ALL)
  if (when === undefined) return new Set(own)
  if (own === undefined) return new Set(when)
  return intersectAudiences(when, own)
}

export function ruleActionExecution(action) {
  const point = actionExecutionPoint(action)
  if (action.kind === 'inject-text') return injectionExecution(action.config, undefined, INJECTION_CHANNELS)
  return eventExecution(point, ACTION_KINDS[action.kind].stages ?? ['event'], action)
}

function normalizeActionGates(action, execution) {
  const inject = action.kind === 'inject-text'
  if (!inject && action.kind !== 'request-params') return
  const target = inject ? action.config : action
  if (inject) {
    for (const field of ['enabled', 'group', 'exclusive']) {
      if (target[field] !== undefined) throw new TypeError(`action ${action.id}: config.${field} 属于规则层，移到 rule.${field}`)
    }
  }
  const fields = inject ? ['audience', 'modelScope', 'promotion'] : ['audience', 'modelScope']
  for (const field of fields) {
    const value = target[field]
    if (inject && field === 'audience' && target.layer === 'system-section' && execution.lifecycle === 'registration' && ['main', 'subagent'].includes(value)) continue
    const neutral = value == null || value === '' || (field === 'modelScope' && value === 'all') || (field === 'promotion' && value === 'none')
    if (!neutral) throw new TypeError(`action ${action.id}: ${inject ? 'config.' : ''}${field} is a legacy gate; move it to rule.if`)
    delete target[field]
  }
}

export function compileRules(specs, options = {}) {
  return instantiateCompiledRules(compileRulePlan(specs, options), options.promptConfigOptions)
}

function rejectMatch(spec, action) {
  if (action.match !== undefined) throw new TypeError(`rule ${spec.id}: action ${action.id}.match 已取消 — 声明路径写不了函数，条件改用 rule.if`)
}

export function compileRulePlan(specs, options = {}, previous) {
  if (!Array.isArray(specs)) throw new TypeError('rules must be an array')
  const builder = rulePlanBuilder(options, previous)
  const variables = structuredClone(options.variables)
  const ids = new Set()
  const pendingConfigs = []
  const moduleId = options.moduleId ?? options.sourceModuleId
  const rules = specs.map((spec, index) => {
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
    try { spec = builder.snapshot(spec) }
    catch (error) {
      for (const { node } of [...expandActionsLenient(spec.then), ...expandActionsLenient(spec.else)]) rejectMatch(spec, node)
      throw error
    }
    const ruleIf = spec.if
    const ruleNegation = ruleIf === undefined ? undefined : { not: ruleIf }
    if (spec.else !== undefined && (ruleIf === undefined || ruleIf === null)) {
      throw new TypeError(`rule ${spec.id}: else requires an if — 规则级 else 不能脱离 if 存在`)
    }
    const expanded = [
      ...expandActions(spec.then, { branchPath: ['then'] }, `rule ${spec.id}.then`),
      ...(spec.else === undefined ? [] : expandActions(spec.else, {
        outer: [ruleNegation],
        bypass: true,
        branchPath: ['else'],
      }, `rule ${spec.id}.else`)),
    ]
    const actionIds = new Set()
    const actions = expanded.map(({ node: source, conditions, bypass, branchPath }, actionIndex) => {
      if (!record(source) || !nonempty(source.id)) throw new TypeError(`rule ${spec.id}: action id must be non-empty`)
      if (actionIds.has(source.id)) throw new TypeError(`rule ${spec.id}: duplicate action id ${source.id}`)
      actionIds.add(source.id)
      if (!Object.hasOwn(ACTION_KINDS, source.kind)) throw new TypeError(`rule ${spec.id}: unknown action ${source.kind}`)
      if (source.kind === 'host-control' && !hostControlDescriptor(source)) {
        throw new TypeError(`rule ${spec.id}: action ${source.id}: unsupported host-control.capability ${JSON.stringify(source.capability)}`)
      }
      if (source.kind === 'request-params' && Object.hasOwn(source, 'maxTokens')) {
        throw new TypeError(`rule ${spec.id}: action ${source.id}: request-params.maxTokens 已退役`)
      }
      const branchKeys = ['if', 'then', 'else'].filter(key => source[key] !== undefined)
      if (branchKeys.length > 0) throw new TypeError(`rule ${spec.id}: action ${source.id} 写了 ${branchKeys.join(', ')} — 分支必须写成无 \`kind\` 的节点`)
      if (source.when !== undefined) throw new TypeError(`rule ${spec.id}: action ${source.id}: "when" 已退役，改用 "if"`)
      if (source.prepend !== undefined) throw new TypeError(`rule ${spec.id}: action ${source.id}: ${PREPEND_RETIRED}`)
      rejectMatch(spec, source)
      const action = { ...source }
      const retiredPersonaInstructions = action.kind === 'persona' && Object.hasOwn(action, 'instructionsMaxBytes')
      if (retiredPersonaInstructions) {
        delete action.instructionsMaxBytes
      }
      if (action.kind === 'inject-text') {
        action.config = injectionConfigSpec(spec, action, options)
        if ((hasSoulCondition(ruleIf) || conditions.some(hasSoulCondition)) && !['pre-step', 'runtime-context'].includes(action.config.layer)) {
          throw new TypeError('soul reminder conditions support only pre-step or runtime-context delivery')
        }
      }
      const execution = ruleActionExecution(action)
      normalizeActionGates(action, execution)
      validateConfig(`rule ${spec.id}: action ${action.id}`, action, ACTION_FIELDS[action.kind])
      if (retiredPersonaInstructions) Object.defineProperty(action, 'retiredFields', { value: ['instructionsMaxBytes'], enumerable: true })
      if (action.kind === 'request-params') {
        for (const field of ['patch', 'unset']) {
          if (record(action[field])) assertLlmCallPatch(action[field], `action ${action.id}.${field}`)
        }
      }
      if (action.kind === 'inject-text') {
        if (action.config.prepend !== undefined) throw new TypeError(`rule ${spec.id}: action ${action.id}: ${PREPEND_RETIRED}`)
        validateConfig(`rule ${spec.id}: action ${action.id} config`, action.config, INJECT_CONFIG_FIELDS)
        if (action.config.layer !== 'system-section' && record(action.config.params)) {
          for (const flag of ['complete', 'suppressRuntimeContext']) {
            if (action.config.params[flag] !== undefined && action.config.params[flag] !== false) {
              throw new TypeError(`rule ${spec.id}: action ${action.id}: config.params.${flag} 只属于 layer system-section — 当前 layer 是 ${JSON.stringify(action.config.layer)}`)
            }
          }
        }
      }
      const channelOrder = action.channelOrder ?? sequence
      if (!Number.isSafeInteger(channelOrder) || channelOrder < 0) throw new TypeError(`action ${action.id}: channelOrder must be a non-negative safe integer`)
      const waterfallPosition = action.waterfallPosition ?? 'default'
      if (!WATERFALL_POSITIONS.has(waterfallPosition)) throw new TypeError(`action ${action.id}: invalid waterfallPosition`)
      if (execution.lifecycle === 'registration' && (ruleIf != null || waterfallPosition !== 'default')) throw new TypeError(`action ${action.id}: registration effects do not support when or waterfall positioning`)
      if (action.kind === 'inject-text' && waterfallPosition !== 'default') throw new TypeError(`action ${action.id}: inject-text placement belongs to its official layer, not waterfallPosition`)
      if (action.kind === 'inject-text') {
        validateActionOptions(action)
        if (!record(action.config)) throw new TypeError(`action ${action.id}: config must be an object`)
        pendingConfigs.push({ action, source: action.config, sequence: channelOrder, ruleId: spec.id, actionIndex })
      } else {
        if (action.kind === 'request-retry' && action.templateFile !== undefined) {
          action.text = retryTextOf(action, 'prompt-actions', options.promptConfigOptions)
        }
        prepareAction(action.kind === 'request-retry' ? { ...action, templateFile: undefined } : action)
      }
      const actionConditions = conjunction(conditions)
      const ownConditions = conjunction(conditions.filter(node => node !== ruleNegation))
      for (const { predicate, subject } of conditionSubjects(ownConditions)) {
        assertSubject(predicate, subject,
          predicate === 'text' ? channelTextSubjects(execution.channel) : channelFactSubjects(execution.channel),
          `rule ${spec.id}: action ${action.id}`)
      }
      if (actionConditions !== undefined && execution.lifecycle === 'registration') {
        throw new TypeError(`action ${action.id}: registration effects do not support conditional branches`)
      }
      return Object.assign(action, { execution, channelOrder, waterfallPosition, actionIndex, bypassRuleWhen: bypass, branchPath, conditions: actionConditions })
    })
    for (const action of actions) {
      if ((spec.executionScope === 'process') !== (hostControlDescriptor(action)?.scope === 'process')) throw new TypeError(`rule ${spec.id}: process actions require executionScope process and only process actions`)
      if (spec.executionScope === 'process' && action.conditions !== undefined) throw new TypeError(`rule ${spec.id}: process defaults do not read Agent conditions`)
    }
    const pointOrders = new Map()
    for (const action of actions) {
      const key = `${action.execution.channel}:${action.execution.phase}:${action.waterfallPosition}`
      const previous = pointOrders.get(key)
      if (previous !== undefined && previous.channelOrder !== action.channelOrder) throw new TypeError(`rule ${spec.id}: conflicting channelOrder for actions ${previous.id} and ${action.id} at ${key}`)
      pointOrders.set(key, action)
    }
    const conditionTrees = {
      when: ruleIf,
      actions: Object.fromEntries(actions.filter(action => action.conditions !== undefined).map(action => [action.id, action.conditions])),
    }
    return {
      id: spec.id, name: spec.name, layer: spec.layer, group: spec.group, groupScope: spec.groupScope ?? 'module', exclusive: spec.exclusive === true, enabled: spec.enabled !== false,
      executionScope: spec.executionScope ?? 'agent',
      sequence, actions, strategyDir: actions.some(action => action.kind === 'inject-text') ? options.promptConfigOptions?.strategyDir : undefined,
      definitionRevision: revision,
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
  const previous = previousInstances && new Map(previousInstances.map(instance => [programs.get(instance), instance]))
  return rules.map(rule => {
    const program = programs.get(rule) ?? rule
    const retained = previous?.get(program)
    if (retained && (promptConfigOptions === undefined || retained.promptConfigOptions === promptConfigOptions)) return retained
    const instance = { ...program, actions: program.actions.map(action => ({ ...action })) }
    instance.promptConfigOptions = promptConfigOptions ?? rule.promptConfigOptions ?? { strategyDir: program.strategyDir }
    for (const action of instance.actions) {
      if (action.kind === 'request-retry') delete action.templateFile
      if (action.compiledConfig !== undefined) {
        const config = { ...action.compiledConfig }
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
