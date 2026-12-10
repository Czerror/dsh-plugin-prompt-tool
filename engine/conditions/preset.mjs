import { importHostPackage } from '../host-package.mjs'
import { getService } from '../shared.mjs'
import { agentOf } from './subject.mjs'
import { UNAVAILABLE } from './availability.mjs'

const AGENT_PRESETS_PACKAGE = '@deepseek-ai/dsh-agent-preset-registry'

/**
 * @param {object|undefined} ctx
 * @param {{ctx?: unknown}|undefined} agent
 * @param {Function} [standingMountFor]
 * @returns {string|undefined}
 */
export function agentPresetId(ctx, agent, standingMountFor) {
  try {
    const service = getService(ctx, 'agentPresets')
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

/**
 * @param {string} [entry]
 * @returns {Promise<Function|undefined>}
 */
export async function loadStandingMountFor(entry) {
  try {
    const module = await importHostPackage(AGENT_PRESETS_PACKAGE, entry)
    return typeof module?.standingMountFor === 'function' ? module.standingMountFor : undefined
  } catch {
    return undefined
  }
}

/**
 * @param {object} options
 * @param {string} options.presetId
 * @param {object} [options.ctx]
 * @param {Function} [options.standingMountFor]
 * @returns {(agent: unknown) => boolean|symbol}
 */
export function createPresetPredicate(options = {}) {
  const presetId = options.presetId
  if (typeof presetId !== 'string' || presetId.length === 0) {
    throw new TypeError('predicates: a preset predicate needs a presetId')
  }
  const ctx = options.ctx
  const standingMountFor = options.standingMountFor
  const predicate = (payload) => {
    const current = agentPresetId(ctx, agentOf(payload), standingMountFor)
    return typeof current === 'string' && current.length > 0 ? current === presetId : UNAVAILABLE
  }
  predicate.kind = 'preset'
  return predicate
}
