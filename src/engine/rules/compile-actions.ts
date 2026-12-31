import type { Action } from '../actions/shared.ts'
import type { CompileRulesOptions, CompiledRuleAction, RuleDefinition } from '../compile/rule-definition.ts'
import type { RuleExecutionPoint } from '../compile/execution-point.ts'
import type { InjectionConfigSpec } from './editor-types.ts'
import type { PromptConfig } from '../compile/prompt-config.ts'
import { retryTextOf } from '../actions/request-retry.ts'
import { eventLimit } from '../actions/runtime-event.ts'
import { ACTION_KINDS, actionExecutionPoint, prepareAction, validateActionOptions } from '../actions/index.ts'
import { ACTION_FIELDS } from '../actions/catalog.ts'
import { FACT_PREDICATE_SUBJECTS, channelFactSubjects, channelTextSubjects } from '../conditions/index.ts'
import { INJECT_CONFIG_FIELDS, INJECTION_CHANNELS, assertLlmCallPatch } from '../schema.ts'
import { stripDeclaredRefs } from '../interpolate.ts'
import { validateConfig } from '../shared.ts'
import { WATERFALL_POSITIONS } from '../trigger.ts'
import { permissionFields } from '../soul-permissions.ts'
import { isEventInjection, soulPermissionValue } from '../../shared/rules.ts'
import { eventExecution, injectionExecution, DEFAULT_INJECTION_LAYER } from '../compile/execution-point.ts'
import { conjunction, expandActions } from '../branch.ts'
import { record } from '../registry/definitions.ts'
import { hostControlDescriptor } from '../host-control-catalog.ts'

const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const hasSoulCondition = (node: unknown): boolean => node !== null && typeof node === 'object'
  && (Object.hasOwn(node, 'soul') || Object.values(node).some(hasSoulCondition))

const PREPEND_RETIRED = '`prepend` 已取消 — 它是未文档化的注册后门（executor 直读 config.prepend），作用只有「注册到最外层」一档：非 inject-text 动作改用 `waterfallPosition: outermost`；`inject-text` 不接受该字段，没有等价写法'

function conditionSubjects(node: unknown, out: {predicate: string; subject: unknown}[] = []) {
  if (!record(node)) return out
  for (const [key, value] of Object.entries(node)) {
    if (key === 'text' && record(value)) out.push({ predicate: 'text', subject: value.subject })
    else if (Object.hasOwn(FACT_PREDICATE_SUBJECTS, key)) out.push({ predicate: key, subject: FACT_PREDICATE_SUBJECTS[key as keyof typeof FACT_PREDICATE_SUBJECTS] })
    else if (key === 'not') conditionSubjects(value, out)
    else if ((key === 'all' || key === 'any' || key === 'notAny') && Array.isArray(value)) {
      for (const child of value) conditionSubjects(child, out)
    }
  }
  return out
}

function assertSubject(predicate: string, subject: unknown, allowed: readonly string[], label: string) {
  if (subject === undefined) {
    throw new TypeError(`${label}: ${predicate} needs an explicit subject — 省略时判定恒为「缺事实」，规则永不命中`)
  }
  if (typeof subject !== 'string' || !allowed.includes(subject)) {
    throw new TypeError(
      `${label}: ${predicate} subject ${JSON.stringify(subject)} is unavailable at this execution point`
      + ` — 本执行点可用 ${allowed.length > 0 ? allowed.join(', ') : '（无）'}；写死条件不会命中`,
    )
  }
}

export function injectionConfigSpec(rule: {id: string; layer?: string}, action: {id: string; kind?: string; config?: unknown}, options: CompileRulesOptions = {}) {
  if (action?.kind !== 'inject-text' || !record(action.config)) throw new TypeError('inject-text config must be an object')
  if (Object.hasOwn(action.config, 'variables')) throw new TypeError('动作 config.variables 已退役；请显式提升为模块 variables，同名不同值须先解决冲突')
  const config = { ...action.config, id: action.config.id ?? `rule:${encodeURIComponent(rule.id)}:${encodeURIComponent(action.id)}`, layer: action.config.layer ?? rule.layer ?? DEFAULT_INJECTION_LAYER } as InjectionConfigSpec
  const variables = record(options.variables) ? options.variables : {}
  if (options.variablesEnabled === false) {
    if (config.strategy === 'placeholder' && (config.fill === 'soul-self' || config.fill === 'soul-self-changes')) return config
    const keys = new Set(Object.keys(variables))
    const strip = (text: string) => stripDeclaredRefs(text, keys)
    if (config.text !== undefined) config.text = strip(config.text)
    if (Array.isArray(config.texts)) config.texts = config.texts.map(strip)
    if (record(config.params) && typeof config.params.text === 'string') config.params = { ...config.params, text: strip(config.params.text) }
  } else config.variables = { ...variables }
  return config
}

export function ruleActionExecution(action: Pick<Action, 'kind' | 'config'> & Record<string, unknown>): RuleExecutionPoint {
  const point = actionExecutionPoint(action)
  if (action.kind === 'inject-text') return injectionExecution(action.config, undefined, INJECTION_CHANNELS)!
  return eventExecution(point, ACTION_KINDS[action.kind]!.stages ?? ['event'], action)
}

function normalizeActionGates(action: Action, execution: RuleExecutionPoint) {
  const inject = action.kind === 'inject-text'
  if (!inject && action.kind !== 'request-params') return
  const target = inject ? action.config! : action
  if (inject) {
    for (const field of ['enabled', 'group', 'exclusive']) {
      if (target[field] !== undefined) throw new TypeError(`action ${action.id}: config.${field} 属于规则层，移到 rule.${field}`)
    }
  }
  const fields = inject ? ['audience', 'modelScope', 'promotion'] : ['audience', 'modelScope']
  for (const field of fields) {
    const value = target[field]
    if (inject && field === 'audience' && target.layer === 'system-section' && execution.lifecycle === 'registration' && (value === 'main' || value === 'subagent')) continue
    const neutral = value == null || value === '' || (field === 'modelScope' && value === 'all') || (field === 'promotion' && value === 'none')
    if (!neutral) throw new TypeError(`action ${action.id}: ${inject ? 'config.' : ''}${field} is a legacy gate; move it to rule.if`)
    delete target[field]
  }
}

export function rejectMatch(spec: { id?: unknown }, action: Record<string, unknown>) {
  if (action.match !== undefined) throw new TypeError(`rule ${spec.id}: action ${action.id}.match 已取消 — 声明路径写不了函数，条件改用 rule.if`)
}

export interface PendingConfig {
  action: Action & { compiledConfig?: PromptConfig }
  source: Record<string, unknown>
  sequence: number
  ruleId: string
  actionIndex: number
}

export function compileActions(spec: RuleDefinition, sequence: number, options: CompileRulesOptions, pendingConfigs: PendingConfig[]): CompiledRuleAction[] {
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
    if (typeof source.kind !== 'string' || !Object.hasOwn(ACTION_KINDS, source.kind)) throw new TypeError(`rule ${spec.id}: unknown action ${source.kind}`)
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
    const action: Action = { ...source, id: source.id, kind: source.kind }
    const injectEvent = isEventInjection(action.kind)
    if (injectEvent) action.maxPerTurn = eventLimit(action)
    if (action.kind === 'soul-permissions') {
      for (const field of ['memory', 'evidence']) {
        if (action[field] !== undefined) action[field] = soulPermissionValue(action, field)
      }
    }
    const retiredAuto = action.kind === 'soul-permissions' && Object.hasOwn(action, 'autoAssist')
    if (retiredAuto) {
      if (typeof action.autoAssist !== 'boolean') throw new TypeError('非法 Soul 权限：autoAssist')
      action.assist = soulPermissionValue(action, 'assist')
      delete action.autoAssist
    }
    const retiredPersonaInstructions = action.kind === 'persona' && Object.hasOwn(action, 'instructionsMaxBytes')
    if (retiredPersonaInstructions) {
      delete action.instructionsMaxBytes
    }
    if (action.kind === 'inject-text') {
      action.config = injectionConfigSpec(spec, action, options) as PromptConfig
    }
    const untrackedDelivery = injectEvent || action.kind === 'inject-text' && !['pre-step', 'runtime-context'].includes(action.config!.layer)
    if (untrackedDelivery && (hasSoulCondition(ruleIf) || conditions.some(hasSoulCondition))) {
      throw new TypeError('soul reminder conditions support only pre-step or runtime-context delivery')
    }
    const execution = ruleActionExecution(action)
    normalizeActionGates(action, execution)
    validateConfig(`rule ${spec.id}: action ${action.id}`, action, ACTION_FIELDS[action.kind]!)
    if (retiredPersonaInstructions) Object.defineProperty(action, 'retiredFields', { value: ['instructionsMaxBytes'], enumerable: true })
    if (action.kind === 'request-params') {
      for (const field of ['patch', 'unset']) {
        if (record(action[field])) assertLlmCallPatch(action[field], `action ${action.id}.${field}`)
      }
    }
    if (action.kind === 'inject-text') {
      if (action.config!.prepend !== undefined) throw new TypeError(`rule ${spec.id}: action ${action.id}: ${PREPEND_RETIRED}`)
      validateConfig(`rule ${spec.id}: action ${action.id} config`, action.config, INJECT_CONFIG_FIELDS)
      if (action.config!.layer !== 'system-section' && record(action.config!.params)) {
        for (const flag of ['complete', 'suppressRuntimeContext']) {
          if (action.config!.params[flag] !== undefined && action.config!.params[flag] !== false) {
            throw new TypeError(`rule ${spec.id}: action ${action.id}: config.params.${flag} 只属于 layer system-section — 当前 layer 是 ${JSON.stringify(action.config!.layer)}`)
          }
        }
      }
    }
    const channelOrder = action.channelOrder ?? sequence
    if (typeof channelOrder !== 'number' || !Number.isSafeInteger(channelOrder) || channelOrder < 0) throw new TypeError(`action ${action.id}: channelOrder must be a non-negative safe integer`)
    const waterfallPosition = action.waterfallPosition ?? 'default'
    if (typeof waterfallPosition !== 'string' || !WATERFALL_POSITIONS.has(waterfallPosition)) throw new TypeError(`action ${action.id}: invalid waterfallPosition`)
    if (execution.lifecycle === 'registration' && (ruleIf != null || waterfallPosition !== 'default')) throw new TypeError(`action ${action.id}: registration effects do not support when or waterfall positioning`)
    if (action.kind === 'inject-text' && waterfallPosition !== 'default') throw new TypeError(`action ${action.id}: inject-text placement belongs to its official layer, not waterfallPosition`)
    if (action.kind === 'inject-text') {
      validateActionOptions(action)
      pendingConfigs.push({ action, source: action.config!, sequence: channelOrder, ruleId: spec.id, actionIndex })
    } else if (retiredAuto && !permissionFields.some(field => action[field] !== undefined)) {
      validateActionOptions(action)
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
  const pointOrders = new Map<string, CompiledRuleAction>()
  for (const action of actions) {
    if ((spec.executionScope === 'process') !== (hostControlDescriptor(action)?.scope === 'process')) throw new TypeError(`rule ${spec.id}: process actions require executionScope process and only process actions`)
    if (spec.executionScope === 'process' && action.conditions !== undefined) throw new TypeError(`rule ${spec.id}: process defaults do not read Agent conditions`)
    const key = `${action.execution.channel}:${action.execution.phase}:${action.waterfallPosition}`
    const previous = pointOrders.get(key)
    if (previous !== undefined && previous.channelOrder !== action.channelOrder) throw new TypeError(`rule ${spec.id}: conflicting channelOrder for actions ${previous.id} and ${action.id} at ${key}`)
    pointOrders.set(key, action)
  }
  return actions
}
