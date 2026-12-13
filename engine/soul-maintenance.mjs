import { pluginContracts } from './capabilities/options.mjs'
import { SOUL_MAINTENANCE_SERVICE } from './service-names.mjs'

export const name = 'soul-maintenance'
export const configContract = pluginContracts[name]
export function apply(ctx, raw, options = {}) {
  const config = configContract.parse(raw, name)
  if (!config.enabled) return
  ctx.inject([SOUL_MAINTENANCE_SERVICE], scopeCtx => {
    scopeCtx.effect(() => scopeCtx.get(SOUL_MAINTENANCE_SERVICE).mount(scopeCtx, config, options), name + ': mount')
  })
}
