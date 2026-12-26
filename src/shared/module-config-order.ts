import type { RuleDefinition } from './rules.ts'

export interface ModuleConfigIdentity {
  moduleId: string
  configId: string
}

export interface ModuleConfigOrderEntry extends ModuleConfigIdentity {
  name: string
  layer: string
  position: string
  sequence: number
  enabled: boolean
  audience?: 'main' | 'subagent' | null
  strategy?: string
  order?: number
}

export interface ModuleConfigOrderSnapshot {
  revision: string
  entries: ModuleConfigOrderEntry[]
}

export type ModuleConfigMove = [ModuleConfigIdentity, ModuleConfigIdentity]

export interface ModuleConfigOrderPatch {
  revision: string
  moved: ModuleConfigOrderEntry[]
  changes: Array<{ moduleId: string; previousDefinitionRevision: string; definitionRevision: string; settingsRevision: string }>
}

export const configIdentityKey = (entry: ModuleConfigIdentity): string => JSON.stringify([entry.moduleId, entry.configId])

export function ruleOrderFields(rule: RuleDefinition): Pick<ModuleConfigOrderEntry, 'layer' | 'position' | 'strategy' | 'audience' | 'order'> {
  const config = rule.then.find(action => action.kind === 'inject-text')?.config as Record<string, unknown> | undefined
  const layer = rule.layer ?? (typeof config?.layer === 'string' ? config.layer : 'pre-step')
  const scope = rule.if?.scope as { audience?: 'main' | 'subagent' } | undefined
  return {
    layer,
    position: typeof config?.position === 'string' ? config.position : 'after-user',
    strategy: typeof config?.strategy === 'string' ? config.strategy : 'static',
    ...(scope?.audience === undefined ? {} : { audience: scope.audience }),
    ...(layer === 'system-section' || layer === 'runtime-context' ? { order: typeof config?.order === 'number' ? config.order : 0 } : {}),
  }
}

export function nextConfigSequence(current: Record<string, number>, reserved: readonly number[] = []): number {
  let next = -10
  for (const value of Object.values(current)) next = Math.max(next, value)
  for (const value of reserved) next = Math.max(next, value)
  next += 10
  if (!Number.isSafeInteger(next)) throw new Error('配置卡排序序号超出安全整数范围')
  return next
}

export function compareModuleConfigOrder(a: ModuleConfigOrderEntry, b: ModuleConfigOrderEntry): number {
  const compare = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0
  return a.sequence - b.sequence || compare(a.moduleId, b.moduleId) || compare(a.configId, b.configId)
}

export function countEnabledConfigs(entries: readonly ModuleConfigOrderEntry[]): { enabled: number; total: number } {
  return { enabled: entries.filter(entry => entry.enabled).length, total: entries.length }
}
