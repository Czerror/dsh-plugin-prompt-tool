import { compareModuleConfigOrder, type ModuleConfigOrderEntry, type ModuleConfigOrderPatch,
  type ModuleConfigOrderSnapshot } from '../../shared/module-config-order.ts'

export const configPositionKey = ({ layer, position }: ModuleConfigOrderEntry): string => JSON.stringify([layer, position])

export function applyOrderPatch(snapshot: ModuleConfigOrderSnapshot, patch: ModuleConfigOrderPatch): ModuleConfigOrderSnapshot | undefined {
  const entries = snapshot.entries.slice()
  for (const moved of patch.moved) {
    const index = entries.findIndex(item => item.moduleId === moved.moduleId && item.configId === moved.configId)
    if (index < 0) return undefined
    entries[index] = moved
  }
  return { revision: patch.revision, entries: entries.sort(compareModuleConfigOrder) }
}
