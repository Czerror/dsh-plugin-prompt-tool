import { readFileSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { canonicalCapabilityId, byLegacy, OFFICIAL_RECIPE_ROWS } from '../shared/capabilities/catalog.ts'
import { assertModuleAssetReference } from './module-file-path.ts'
import { assertNoModuleLinks } from './module-install.ts'
import type { ModuleSpec } from './module-spec.ts'

export type CompositionReader = (file: string, encoding: 'utf8') => string

export function validateModuleSource(spec: ModuleSpec, templateDir?: string, read: CompositionReader = readFileSync) {
  if (spec.modules !== undefined || spec.capabilities !== undefined) {
    const modules = spec.modules ?? []
    if (!Array.isArray(modules)) throw new Error(`module ${spec.id}: modules must be an array`)
    const names = new Set<string>()
    for (const raw of modules) {
      const id = typeof raw === 'string' ? canonicalCapabilityId(raw) : raw
      if (typeof id !== 'string' || !id) throw new Error(`module ${spec.id}: modules must be non-empty strings`)
      if (names.has(id)) throw new Error(`module ${spec.id}: duplicate composition module ${JSON.stringify(id)}`)
      assertKnownModule(id)
      names.add(id)
    }
    return { modules: [...names] }
  }
  const name = typeof spec.composition === 'string' ? spec.composition : ''
  if (!name) throw new Error(`module ${spec.id}: no modules list and no composition declared`)
  if (name.includes('\n')) return parseRows(name, spec)
  if (!name.startsWith('./')) {
    assertKnownModule(name)
    return { modules: [canonicalCapabilityId(name)] }
  }
  if (templateDir === undefined) throw new Error(`module ${spec.id}: composition relative path needs a templateDir (${JSON.stringify(name)})`)
  assertModuleAssetReference(name, 'composition')
  const root = resolve(templateDir)
  const file = resolve(root, name.slice(2))
  if (file !== root && !file.startsWith(root + sep)) {
    throw new Error(`module ${spec.id}: composition path escapes template dir (${JSON.stringify(name)})`)
  }
  assertNoModuleLinks(file)
  return parseRows(read(file, 'utf8'), spec)
}

function assertKnownModule(id: string) {
  if (!byLegacy.get(id) && !OFFICIAL_RECIPE_ROWS.includes(id)) throw new TypeError('未知组合模块 ' + id)
}

function parseRows(text: string, spec: ModuleSpec) {
  const rows = parseYaml(text, { logLevel: 'error' })
  if (!Array.isArray(rows)) throw new Error(`module ${spec.id}: composition must be a YAML array`)
  return { rows }
}
