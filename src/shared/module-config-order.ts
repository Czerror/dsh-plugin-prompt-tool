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

export const configIdentityKey = (entry: ModuleConfigIdentity): string => JSON.stringify([entry.moduleId, entry.configId])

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
