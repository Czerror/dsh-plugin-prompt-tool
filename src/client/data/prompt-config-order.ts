import type { PromptConfigDraft } from '../prompt-tool-types.ts'
import { configIdentityKey, type ModuleConfigOrderEntry } from '../../shared/module-config-order.ts'

export function moduleOrderConfigs(entries: readonly ModuleConfigOrderEntry[]): PromptConfigDraft[] {
  return entries.map(entry => ({
    id: configIdentityKey(entry), name: entry.name, enabled: entry.enabled,
    layer: entry.layer, position: entry.position, order: entry.order, sequence: entry.sequence,
    audience: entry.audience, strategy: entry.strategy,
  }))
}

const layerOf = (config: SortableConfig): string => config.layer ?? 'pre-step'

type SortableConfig = Pick<PromptConfigDraft, 'layer' | 'position'>

export const configPositionKey = (config: SortableConfig): string => JSON.stringify([layerOf(config), config.position ?? 'after-user'])
export const sameConfigPosition = (left: SortableConfig, right: SortableConfig): boolean => configPositionKey(left) === configPositionKey(right)

export function swapConfigOrder(all: PromptConfigDraft[], sourceId: string, targetId: string): PromptConfigDraft[] {
  if (sourceId === targetId) return all
  const sourceIndex = all.findIndex(config => config.id === sourceId)
  const targetIndex = all.findIndex(config => config.id === targetId)
  const source = all[sourceIndex], target = all[targetIndex]
  if (source === undefined || target === undefined || !sameConfigPosition(source, target)) return all
  const next = all.slice()
  next[sourceIndex] = target
  next[targetIndex] = source
  return next
}
