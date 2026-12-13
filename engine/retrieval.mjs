import { pluginContracts } from './capabilities/options.mjs'
import { toolServiceName } from './service-names.mjs'

export const name = 'retrieval'
export const inject = ['tools']
export const configContract = pluginContracts[name]

export function apply(ctx, raw, options) {
  const config = configContract.parse(raw, name)
  if (!config.enabled) return
  const fiber = ctx.inject([toolServiceName(name)], scopeCtx => scopeCtx.effect(() => scopeCtx.get(toolServiceName(name)).mount(scopeCtx, config, options)))
  return () => { void fiber.dispose() }
}
