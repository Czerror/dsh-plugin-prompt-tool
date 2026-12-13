import type { Fields, ConditionInput, Predicate } from '../compile/condition-tree.ts'
import type { ConditionContext } from './index.ts'
import { importHostPackage } from '../host-package.mjs'
import { getService } from '../shared.ts'
import { agentOf } from './subject.ts'
import { UNAVAILABLE } from './availability.ts'

export interface StandingMount { presetId?: string }
export type StandingMountFor = (ctx: unknown) => StandingMount | undefined

const AGENT_PRESETS_PACKAGE = '@deepseek-ai/dsh-agent-preset-registry'

export function agentPresetId(ctx: ConditionContext['ctx'], agent: ReturnType<typeof agentOf>, standingMountFor?: StandingMountFor) {
  try {
    const service = ctx && getService<{ composedPreset(ctx: unknown): string | undefined }>(ctx, 'agentPresets')
    const composed = typeof service?.composedPreset === 'function'
      ? service.composedPreset(agent?.ctx)
      : undefined
    if (composed !== undefined && composed !== null) return composed
    const mount = typeof standingMountFor === 'function' ? standingMountFor(agent?.ctx) : undefined
    return mount?.presetId
  } catch {
    return undefined
  }
}

export async function loadStandingMountFor(entry?: string): Promise<StandingMountFor | undefined> {
  try {
    const module = await importHostPackage(AGENT_PRESETS_PACKAGE, entry) as { standingMountFor?: StandingMountFor } | undefined
    return typeof module?.standingMountFor === 'function' ? module.standingMountFor : undefined
  } catch {
    return undefined
  }
}

export function createPresetPredicate(options: Fields & Pick<ConditionContext, 'ctx' | 'standingMountFor'> = {}) {
  const presetId = options.presetId
  if (typeof presetId !== 'string' || presetId.length === 0) {
    throw new TypeError('predicates: a preset predicate needs a presetId')
  }
  const ctx = options.ctx
  const standingMountFor = options.standingMountFor
  const predicate: Predicate = (payload: ConditionInput) => {
    const current = agentPresetId(ctx, agentOf(payload), standingMountFor)
    return typeof current === 'string' && current.length > 0 ? current === presetId : UNAVAILABLE
  }
  predicate.kind = 'preset'
  return predicate
}
