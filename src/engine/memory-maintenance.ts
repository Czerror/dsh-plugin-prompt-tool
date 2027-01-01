import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { pluginContracts } from './capabilities/options.ts'
import { MEMORY_MAINTENANCE_SERVICE } from './service-names.ts'

export const name = 'memory-maintenance'
export const configContract = pluginContracts[name]

interface MaintenanceOptions { agent?: Agent; sourceModuleId?: string; sourceModuleDir?: string }
interface MaintenanceService {
  mount(ctx: Context, config: ReturnType<typeof configContract.parse>, options: MaintenanceOptions): () => void
}

export function apply(ctx: Context, raw: unknown, options: MaintenanceOptions = {}) {
  const config = configContract.parse(raw, name)
  if (!config.enabled) return
  ctx.inject([MEMORY_MAINTENANCE_SERVICE], scopeCtx => {
    scopeCtx.effect(() => {
      const maintenance: MaintenanceService = scopeCtx.get(MEMORY_MAINTENANCE_SERVICE)
      return maintenance.mount(scopeCtx, config, options)
    }, name + ': mount')
  })
}
