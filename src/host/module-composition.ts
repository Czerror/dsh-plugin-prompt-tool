import { readFileSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { capabilityDefinition, compositionRow, type CapabilityDeclaration } from '../shared/capabilities/catalog.ts'
import { impliedModulesForParams } from '../shared/capabilities/module-configuration.ts'
import { assertModuleAssetReference } from './module-file-path.ts'
import { assertNoModuleLinks } from './module-install.ts'
import type { ModuleSpec } from './module-spec.ts'

export type CompositionReader = (file: string, encoding: 'utf8') => string

function externalComposition(spec: ModuleSpec, templateDir: string | undefined, read: CompositionReader): unknown {
  const name = typeof spec.composition === 'string' ? spec.composition : ''
  if (!name) throw new Error(`module ${spec.id}: no modules list and no composition declared`)
  if (name.includes('\n')) return parseYaml(name, { logLevel: 'silent' })
  if (!name.startsWith('./')) return [compositionRow(name, process.platform)]
  if (templateDir === undefined) throw new Error(`module ${spec.id}: composition relative path needs a templateDir (${JSON.stringify(name)})`)
  assertModuleAssetReference(name, 'composition')
  const root = resolve(templateDir)
  const file = resolve(root, name.slice(2))
  if (file !== root && !file.startsWith(root + sep)) {
    throw new Error(`module ${spec.id}: composition path escapes template dir (${JSON.stringify(name)})`)
  }
  assertNoModuleLinks(file)
  return parseYaml(read(file, 'utf8'), { logLevel: 'silent' })
}

export function loadComposition(spec: ModuleSpec, params: Record<string, unknown>, declarations: CapabilityDeclaration[],
  templateDir?: string, read: CompositionReader = readFileSync) {
  const modules = spec.modules ?? (spec.capabilities === undefined ? undefined : [])
  if (!Array.isArray(modules)) return { rows: externalComposition(spec, templateDir, read), implied: [] }
  const names = new Set<string>()
  for (const id of modules) {
    if (typeof id !== 'string' || !id) throw new Error(`module ${spec.id}: modules must be non-empty strings`)
    if (names.has(id)) throw new Error(`module ${spec.id}: duplicate composition module ${JSON.stringify(id)}`)
    names.add(id)
  }
  for (const entry of declarations) {
    const id = capabilityDefinition(entry.use).legacy
    if (id && entry.mode !== 'disable') names.add(id)
  }
  const implied = spec.capabilities === undefined ? impliedModulesForParams(params, spec.moduleConfigs) : []
  for (const id of implied) names.add(id)
  if (spec.capabilities === undefined && spec.rules?.length) names.add('rule-engine')
  return { rows: Array.from(names, id => compositionRow(id, process.platform)), implied }
}

export function applyModuleConfigs(rows: unknown, configs: Record<string, Record<string, unknown>>): void {
  if (!Array.isArray(rows) || !Object.keys(configs).length) return
  for (const row of rows) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
    if (Array.isArray(row.config)) {
      if (!Object.hasOwn(configs, row.id)) applyModuleConfigs(row.config, configs)
      continue
    }
    if (!Object.hasOwn(configs, row.id) || (row.config != null && typeof row.config !== 'object')) continue
    const config = { ...row.config, ...configs[row.id] }
    for (const key of Object.keys(config)) if (config[key] === undefined) delete config[key]
    row.config = config
  }
}

export function assertCompositionArray(rows: unknown, spec: ModuleSpec): unknown[] {
  if (!Array.isArray(rows)) throw new Error(`module ${spec.id}: composition must be a YAML array`)
  const unresolved = JSON.stringify(rows).match(/__[A-Za-z0-9_]+__/g)
  if (unresolved !== null) throw new Error(`module ${spec.id}: composition has unresolved variables: ${unresolved.join(', ')}`)
  return rows
}
