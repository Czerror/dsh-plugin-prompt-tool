import { soulPermissionValue, type RuleAction, type RuleBranch, type RuleCondition, type RuleNode } from '../../../shared/rules.ts'
import { BUILTIN_ACTIVITY_STATES } from '../../../shared/session-activities.ts'
import type { PromptToolLocaleKey, PromptToolTranslate } from '../../locales.ts'
import { hostCapabilityLabel, permissionLabel, permissionOptions, triggerLabel, triggerOptionLabel } from './rule-labels.ts'
import {
  AUDIENCE_LABEL_KEYS, LAYER_LABEL_KEYS, MODEL_SCOPE_LABEL_KEYS, POSITION_LABEL_KEYS,
  PROMOTION_LABEL_KEYS, STRATEGY_LABEL_KEYS, SUBJECT_LABEL_KEYS, translateLabel,
} from './prompt-config-policy.ts'

export type { RuleNode }

export function definitionPath(path: string): Array<string | number> {
  return path.split(':').filter((part, index, parts) => !(part === '0' && parts[index - 1] === 'not'))
    .map(part => /^\d+$/.test(part) ? Number(part) : part)
}

export function valueAt(source: unknown, path: string): unknown {
  return definitionPath(path).reduce<unknown>((value, part) => value !== null && typeof value === 'object'
    ? (value as Record<string | number, unknown>)[part] : undefined, source)
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

export const isActionNode = (node: unknown): node is RuleAction => {
  const kind = asRecord(node).kind
  return typeof kind === 'string' && kind.length > 0
}
export const isBranchNode = (node: unknown): node is RuleBranch => !isActionNode(node) && Array.isArray(asRecord(node).then)
export const nodeList = (value: unknown): RuleNode[] => Array.isArray(value) ? value as RuleNode[] : []

const SUMMARY_LIMIT = 2

const VALUE_LABEL_KEYS: Record<string, Record<string, PromptToolLocaleKey>> = {
  subject: SUBJECT_LABEL_KEYS,
  audience: AUDIENCE_LABEL_KEYS,
  modelScope: MODEL_SCOPE_LABEL_KEYS,
  layer: LAYER_LABEL_KEYS as Record<string, PromptToolLocaleKey>,
  strategy: STRATEGY_LABEL_KEYS,
  position: POSITION_LABEL_KEYS,
  promotion: PROMOTION_LABEL_KEYS,
}

function clipped(t: PromptToolTranslate, items: readonly string[], separator: string): string {
  if (items.length <= SUMMARY_LIMIT) return items.join(separator)
  return t('rules.steps.more', { head: items.slice(0, SUMMARY_LIMIT).join(separator), count: items.length })
}

export function valueText(t: PromptToolTranslate, key: string, value: unknown): string {
  if (typeof value === 'boolean') return value ? t('rules.steps.yes') : t('rules.steps.no')
  if (typeof value === 'number') return String(value)
  if (typeof value === 'string') {
    if (key === 'activityId' && Object.hasOwn(BUILTIN_ACTIVITY_STATES, value)) return triggerLabel(t, value)
    const keys = VALUE_LABEL_KEYS[key]
    return keys === undefined ? value : translateLabel(t, keys, value)
  }
  if (Array.isArray(value)) return clipped(t, value.map(item => valueText(t, key, item)), t('rules.steps.listSeparator'))
  if (key === 'activity') {
    const { activityId, op = 'eq', value: threshold, ...filters } = asRecord(value)
    if (typeof op === 'string' && typeof threshold === 'string') {
      const comparison = [valueText(t, 'activityId', activityId), triggerOptionLabel(t, op), threshold].filter(Boolean).join(' ')
      return [comparison, valueText(t, key, filters)].filter(Boolean).join(' · ')
    }
  }
  const record = asRecord(value)
  if (key === 'admitting' && typeof record.present === 'boolean') return valueText(t, 'present', record.present)
  if (key === 'autoReview' && typeof record.kind === 'string') return triggerOptionLabel(t, record.kind)
  const entries = Object.entries(record)
  if (entries.length === 0) return ''
  return clipped(t, entries.map(([field, item]) => `${triggerLabel(t, field)}=${valueText(t, field, item)}`), t('rules.steps.listSeparator'))
}

export function conditionSummary(t: PromptToolTranslate, condition: RuleCondition | undefined): string {
  if (condition === undefined) return t('triggers.unconditional')
  const record = asRecord(condition)
  const kinds = Object.keys(record)
  if (kinds.length !== 1) return t('rules.steps.complex', { count: kinds.length })
  const kind = kinds[0]!
  const value = record[kind]
  if (kind === 'not') return t('rules.steps.not', { value: conditionSummary(t, asRecord(value)) })
  if (kind === 'all' || kind === 'any' || kind === 'notAny') {
    const children = nodeList(value).map(child => conditionSummary(t, asRecord(child)))
    if (children.length === 0) return triggerLabel(t, kind)
    if (kind === 'all') return clipped(t, children, ` ${t('rules.steps.and')} `)
    const joined = clipped(t, children, ` ${t('rules.steps.or')} `)
    return kind === 'any' ? joined : t('rules.steps.not', { value: joined })
  }
  const detail = valueText(t, kind, value)
  return detail.length === 0 ? triggerLabel(t, kind) : t('rules.steps.condition', { kind: triggerLabel(t, kind), detail })
}

function textLead(text: string): string {
  for (const raw of text.split('\n')) {
    const line = raw.replace(/^[#>\s*-]+/, '').trim()
    if (line.length > 0) return line.length > 28 ? `${line.slice(0, 28)}…` : line
  }
  return ''
}

export function actionDetail(t: PromptToolTranslate, configuration: unknown): string {
  const config = asRecord(configuration)
  const parts: string[] = []
  if (typeof config.layer === 'string' && config.layer.length > 0) parts.push(translateLabel(t, LAYER_LABEL_KEYS as Record<string, PromptToolLocaleKey>, config.layer))
  if (typeof config.strategy === 'string' && config.strategy.length > 0) parts.push(translateLabel(t, STRATEGY_LABEL_KEYS, config.strategy))
  const lead = typeof config.text === 'string' ? textLead(config.text) : ''
  if (lead.length > 0) parts.push(lead)
  else {
    const entries = Object.entries(asRecord(config.patch)).filter(([, value]) => value !== undefined && value !== '')
    if (entries.length > 0) parts.push(clipped(t, entries.map(([key, value]) => `${key}=${valueText(t, key, value)}`), t('rules.steps.listSeparator')))
  }
  return parts.join(' · ')
}

export function actionSummary(t: PromptToolTranslate, action: RuleAction): string {
  if (action.kind === 'host-control') return hostCapabilityLabel(t, action.capability)
  if (action.action === 'observe' || action.action === 'inject' || action.action === 'replace-log') return triggerOptionLabel(t, action.action)
  if ((action.kind === 'auxiliary-dispatch' || action.kind === 'auxiliary-prompt') && typeof action.task === 'string') return triggerOptionLabel(t, action.task)
  if (action.kind === 'activity') {
    const operation = t(action.operation === 'clear' ? 'activity.clear' : 'activity.set')
    return [operation, action.name || action.activityId, action.label || action.state].filter(Boolean).join(' · ')
  }
  if (action.kind === 'soul-permissions') {
    const fields = Object.entries(permissionOptions).flatMap(([key, choices]) => {
      const choice = choices.find(value => value === soulPermissionValue(action, key))
      return choice === undefined ? [] : [`${triggerLabel(t, key)}=${permissionLabel(t, choice)}`]
    })
    return clipped(t, fields, t('rules.steps.listSeparator'))
  }
  if (action.kind === 'inject-text') {
    const config = asRecord(action.config)
    if (typeof config.text === 'string' && config.text.trim()) return textLead(config.text)
  }
  if (action.kind !== 'tool-visibility') return actionDetail(t, action.config)
  return [
    Array.isArray(action.allow) && `${t('rules.surface.fixedTools')} ${action.allow.length || t('rules.surface.emptyAllow')}`,
    Array.isArray(action.deny) && `${t('rules.surface.deniedTools')} ${action.deny.length}`,
  ].filter(Boolean).join(' · ')
}

export function countNodes(nodes: readonly RuleNode[]): { actions: number; branches: number } {
  return nodes.reduce((total, node) => {
    if (!isBranchNode(node)) return { actions: total.actions + 1, branches: total.branches }
    const then = countNodes(nodeList(node.then))
    const otherwise = countNodes(nodeList(node.else))
    return {
      actions: total.actions + then.actions + otherwise.actions,
      branches: total.branches + 1 + then.branches + otherwise.branches,
    }
  }, { actions: 0, branches: 0 })
}

export function collectActionIds(nodes: readonly RuleNode[], into: Set<string> = new Set()): Set<string> {
  for (const node of nodes) {
    if (isActionNode(node)) into.add(node.id)
    else if (isBranchNode(node)) { collectActionIds(nodeList(node.then), into); collectActionIds(nodeList(node.else), into) }
  }
  return into
}

export function countConditions(condition: RuleCondition | undefined): number {
  if (condition === undefined) return 0
  const record = asRecord(condition)
  const kind = Object.keys(record)[0]
  if (kind === 'all' || kind === 'any' || kind === 'notAny') {
    return nodeList(record[kind]).reduce((total, child) => total + countConditions(asRecord(child)), 0)
  }
  if (kind === 'not') return countConditions(asRecord(record.not))
  return 1
}

export function conditionalActions(nodes: readonly RuleNode[], inherited = false, into: RuleAction[] = []): RuleAction[] {
  for (const node of nodes) {
    if (isActionNode(node)) { if (inherited) into.push(node); continue }
    if (isBranchNode(node)) {
      const inner = inherited || node.if !== undefined
      conditionalActions(nodeList(node.then), inner, into)
      conditionalActions(nodeList(node.else), inner, into)
    }
  }
  return into
}

export function isValidNode(node: unknown): boolean {
  if (isBranchNode(node)) {
    const record = asRecord(node)
    return nodeList(record.then).every(isValidNode) && nodeList(record.else).every(isValidNode)
  }
  const record = asRecord(node)
  return isActionNode(node) && typeof record.id === 'string' && record.id.length > 0
}
