import { byLegacy, OFFICIAL_RECIPE_ROWS } from '../shared/capabilities/catalog.ts'
import type { ModuleSpec } from './module-spec.ts'
import { ModuleWriteError } from './module-write.ts'

export function assertEditableComposition(source: Record<string, unknown>) {
  if (![source.modules, source.capabilities, source.resourceRefs].some(Array.isArray)) {
    throw new ModuleWriteError('当前组合没有可编辑的能力清单')
  }
}

export function validateModuleSource(spec: ModuleSpec): string[] | null {
  if (spec.modules === undefined) return spec.capabilities === undefined && spec.resourceRefs === undefined ? null : []
  const modules = spec.modules
  if (!Array.isArray(modules)) throw new Error(`module ${spec.id}: modules must be an array`)
  const names = new Set<string>()
  for (const id of modules) {
    if (typeof id !== 'string' || !id) throw new Error(`module ${spec.id}: modules must be non-empty strings`)
    if (names.has(id)) throw new Error(`module ${spec.id}: duplicate composition module ${JSON.stringify(id)}`)
    if (!byLegacy.get(id) && !OFFICIAL_RECIPE_ROWS.includes(id)) throw new TypeError('未知组合模块 ' + id)
    names.add(id)
  }
  return modules
}
