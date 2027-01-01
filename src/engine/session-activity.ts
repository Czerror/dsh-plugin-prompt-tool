import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Action, BindAction } from './actions/shared.ts'
import type { Fields, Predicate } from './compile/condition-tree.ts'
import type { ConditionContext } from './conditions/index.ts'
import { sessionOf } from './conditions/subject.ts'
import { UNAVAILABLE } from './conditions/availability.ts'
import { variableComparison } from './conditions/variable.ts'
import { BUILTIN_ACTIVITY_STATES, type SessionActivityStatus } from '../shared/session-activities.ts'
import { isModuleId } from '../shared/module-ids.ts'

export const RULE_ACTIVITIES = 'promptToolRuleActivities'
export const activityStatuses = ['running', 'attention', 'waiting', 'done', 'failed', 'canceled', 'inactive'] satisfies SessionActivityStatus[]
export interface ActivityFact {
  moduleId: string
  activityId: string
  state: string
  name: string
  label: string
  status: SessionActivityStatus
  value?: string
}
export interface ActivityDefinition {
  moduleId: string
  ruleId: string
  actionId: string
  activityId: string
  state?: string
  name: string
  label: string
  status: SessionActivityStatus
  scope: 'session' | 'global'
  variable?: string
  variableScope: 'module' | 'global' | 'session'
  test?: ReturnType<typeof variableComparison>
  exposeValue: boolean
  clear: boolean
}
export interface RuleActivities {
  register(agent: Agent, definition: ActivityDefinition): { run(signal: AbortSignal): Promise<void>; dispose(): void }
  read(sessionId: string, reader: string, source: string, activities?: readonly string[]): ActivityFact[] | undefined
}
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[\p{L}\p{N}_-]+$/u.test(value)
function choice<T extends string>(value: unknown, choices: readonly T[], field: string): T {
  const match = choices.find(item => item === value)
  if (!match) throw new TypeError('活动字段无效：' + field)
  return match
}
function select(value: unknown, field: string): string[] {
  if (value === undefined) return []
  const list = Array.isArray(value) ? value : [value]
  if (!list.length || !list.every(identifier)) throw new TypeError('活动标识无效：' + field)
  return list
}
export function createActivityPredicate(options: Fields, context: ConditionContext): Predicate {
  const source = options.moduleId
  if (source !== undefined && source !== '*' && !isModuleId(source)) throw new TypeError('活动来源模块无效')
  const activities = select(options.activityId, 'activityId')
  const states = select(options.state, 'state')
  const statuses = select(options.status, 'status').map(s => choice(s, activityStatuses, 'status'))
  const match = choice(options.match ?? 'any', ['any', 'all', 'none'] as const, 'match')
  if (options.op !== undefined) choice(options.op, ['eq', 'ne', 'gt', 'gte', 'lt', 'lte'], 'op')
  const compare = options.op === undefined && options.value === undefined ? undefined : variableComparison(options)
  const predicate: Predicate = input => {
    const sessionId = sessionOf(input)?.id
    const service = context.ctx?.get(RULE_ACTIVITIES) as RuleActivities | undefined
    if (!sessionId || !service || !context.moduleId) return UNAVAILABLE
    const items = service.read(sessionId, context.moduleId, source ?? context.moduleId, activities)
    if (!items) return UNAVAILABLE
    const hits = items.filter(row => (!activities.length || activities.includes(row.activityId))
      && (!states.length || states.includes(row.state)) && (!statuses.length || statuses.includes(row.status))
      && (!compare || row.value !== undefined && compare(row.value)))
    if (match === 'none') return !hits.length
    if (!hits.length) return false
    return match === 'any' || activities.every(id => hits.some(row => row.activityId === id))
      && states.every(state => hits.some(row => row.state === state))
      && statuses.every(status => hits.some(row => row.status === status))
  }
  predicate.kind = 'activity'
  return predicate
}

export function prepareActivity(action: Action, _plugin: string, _options?: unknown, owner?: string[]): BindAction {
  const { activityId, state, variable, name, label, exposeValue } = action
  const clear = choice(action.operation ?? 'set', ['set', 'clear'], 'operation') === 'clear'
  if (!identifier(activityId)) throw new TypeError('活动 ID 无效')
  if (Object.hasOwn(BUILTIN_ACTIVITY_STATES, activityId)) {
    throw new TypeError(`活动 ID ${activityId} 与内置活动重名，请重命名自定义活动并更新引用`)
  }
  if (!(clear && state === undefined) && !identifier(state)) throw new TypeError('请指定有效的活动状态 ID')
  if (name !== undefined && typeof name !== 'string' || label !== undefined && typeof label !== 'string'
    || exposeValue !== undefined && typeof exposeValue !== 'boolean') throw new TypeError('活动名称、状态名称或公开值选项无效')
  if (variable !== undefined && (typeof variable !== 'string' || !variable.trim())) throw new TypeError('请提供有效的绑定变量')
  if (variable === undefined && [action.variableScope, action.op, action.value, exposeValue].some(item => item !== undefined)) throw new TypeError('请先选择绑定变量')
  if (action.op === 'absent') throw new TypeError('活动绑定缺值时不展示')
  const definition: ActivityDefinition = {
    moduleId: owner?.[0] ?? '', ruleId: owner?.[1] ?? '', actionId: action.id, activityId, state, clear,
    name: name || activityId, label: label || state || '', status: choice(action.status ?? 'attention', activityStatuses, 'status'),
    scope: choice(action.scope ?? 'session', ['session', 'global'] as const, 'scope'), variable,
    variableScope: choice(action.variableScope ?? 'module', ['module', 'global', 'session'] as const, 'variableScope'),
    test: variable === undefined ? undefined : variableComparison({ op: action.op ?? 'present', value: action.value }),
    exposeValue: exposeValue === true,
  }
  return (ctx, { agent, on, collect, take, warnOnce }) => {
    const service = ctx.get(RULE_ACTIVITIES) as RuleActivities | undefined
    if (!agent || !service || !definition.moduleId) throw new Error('活动需要已装配模块和活动服务')
    const binding = service.register(agent, definition)
    collect(binding.dispose)
    on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (decision.kind !== 'reject' && payload.agent === agent && !payload.signal.aborted && take(payload)) {
        try { await binding.run(payload.signal) }
        catch (error) { if (!payload.signal.aborted) warnOnce('活动状态更新失败：' + String(error)) }
      }
      return decision
    })
  }
}

export function activityRuntimeValue(service: RuleActivities | undefined, reader: string, sessionId: string, key: string) {
  const [, source, activity, state, field, ...rest] = key.split('.')
  if (!source || !activity || !state || !field || rest.length) return
  const items = service?.read(sessionId, reader, source === 'self' ? reader : source, activity === '*' ? undefined : [activity])
  if (!items) return
  const matches = items.filter(row => (activity === '*' || row.activityId === activity) && (state === '*' || row.state === state))
  if (field === 'count') return String(matches.length)
  if (field === 'value' || field === 'name' || field === 'label' || field === 'moduleId'
    || field === 'activityId' || field === 'state' || field === 'status') {
    const values = matches.flatMap(row => row[field] === undefined ? [] : [row[field]])
    if (values.length) return values.join('、')
  }
}
