import type { RuleDefinition } from '../../../shared/rules.ts'
import { conditionalActions, nodeList } from './rule-steps.ts'

type RecordValue = Record<string, unknown>


export function toolAllowRemoval(rule: RuleDefinition, value: RecordValue): RecordValue | 'options' | 'catalog' {
  if (value.discovery !== undefined || value.requireMatch === true) return 'options'
  const actions = conditionalActions([...nodeList(rule.then), ...nodeList(rule.else)], true)
  for (const { kind, config } of actions) {
    if (kind !== 'inject-text' || !config || typeof config !== 'object' || !('fill' in config) || config.fill !== 'tool-catalog') continue
    const params = 'params' in config && config.params
    if (params && typeof params === 'object' && 'action' in params && params.action === value.id) return 'catalog'
  }
  const next = { ...value }
  delete next.allow
  if (next.deny === undefined) next.deny = []
  return next
}
