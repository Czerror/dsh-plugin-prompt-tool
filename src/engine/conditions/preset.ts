import type { Fields, ConditionInput, Predicate } from '../compile/condition-tree.ts'
import type { ConditionContext } from './index.ts'
import { getService } from '../shared.ts'
import { agentOf } from './subject.ts'
import { UNAVAILABLE } from './availability.ts'

export function agentPresetId(ctx: ConditionContext['ctx'], agent: ReturnType<typeof agentOf>) {
  try {
    const service = ctx && getService<{ composedPreset(ctx: unknown): string | undefined }>(ctx, 'agentPresets')
    return service?.composedPreset(agent?.ctx)
  } catch {
    return undefined
  }
}

export function createPresetPredicate(options: Fields & Pick<ConditionContext, 'ctx'> = {}) {
  const presetId = options.presetId
  if (typeof presetId !== 'string' || presetId.length === 0) {
    throw new TypeError('predicates: a preset predicate needs a presetId')
  }
  const ctx = options.ctx
  const predicate: Predicate = (payload: ConditionInput) => {
    const current = agentPresetId(ctx, agentOf(payload))
    return typeof current === 'string' && current.length > 0 ? current === presetId : UNAVAILABLE
  }
  predicate.kind = 'preset'
  return predicate
}
