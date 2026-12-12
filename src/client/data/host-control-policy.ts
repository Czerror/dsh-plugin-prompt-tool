import type { RuleDefinition, RuleEditorMeta } from '../../shared/rules.ts'

export function scopedRuleMeta(meta: RuleEditorMeta, scope: RuleDefinition['executionScope']): RuleEditorMeta {
  const process = scope === 'process'
  const hostControls = meta.hostControls?.filter(control => control.scope === (scope === undefined ? 'agent' : scope)) ?? []
  const initial = hostControls.find(control => control.default)
  const actions = meta.actions.flatMap(entry => {
    if (entry.kind !== 'host-control') return process ? [] : [entry]
    if (!initial) return []
    return [{ ...entry, example: { kind: entry.kind, capability: initial.capability, value: initial.value }, supportsWhen: !process && entry.supportsWhen }]
  })
  return { ...meta, hostControls, actions, predicates: process ? [] : meta.predicates }
}
