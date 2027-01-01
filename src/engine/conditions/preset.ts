import type { Fields, ConditionInput, Predicate } from '../compile/condition-tree.ts'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { agentOf } from './subject.ts'
import { UNAVAILABLE } from './availability.ts'

export function createPresetPredicate({ presetId }: Fields = {}) {
  if (typeof presetId !== 'string' || presetId.length === 0) {
    throw new TypeError('predicates: a preset predicate needs a presetId')
  }
  const predicate: Predicate = (payload: ConditionInput) => {
    const ctx = agentOf(payload)?.ctx
    const current = ctx?.get('agentPresets')?.composedPreset(ctx)
    return current ? current === presetId : UNAVAILABLE
  }
  predicate.kind = 'preset'
  return predicate
}
