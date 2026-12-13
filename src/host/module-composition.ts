import { existsSync, readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { Pair, Scalar, YAMLMap, YAMLSeq, parse as parseYaml, parseDocument } from 'yaml'
import { capabilityDefinition, parseCapabilities } from '../shared/capabilities/catalog.ts'
import { impliedModulesForParams } from '../shared/capabilities/module-configuration.ts'
import { assertModuleAssetReference } from './module-file-path.ts'
import { assertNoModuleLinks } from './module-install.ts'
import { packageEngineDir } from './module-dirs.ts'
import type { ModuleSpec } from './module-spec.ts'

export function compositionModuleDirs(): string[] {
  return [join(packageEngineDir(), 'compositions', 'source', 'local')]
}

function assertBareModuleName(name: string): void {
  if (name.includes('/') || name.includes('\\') || name === '.' || name === '..' || name.includes('..')) {
    throw new Error(`composition module name ${JSON.stringify(name)} must be a bare library name`)
  }
}

export function moduleFile(name: string): string {
  assertBareModuleName(name)
  const file = join(compositionModuleDirs()[0]!, `${name}.yml`)
  if (!existsSync(file)) throw new Error(`composition module ${name} not found in source/local`)
  return file
}

function assembleModules(spec: ModuleSpec, read: (file: string, encoding: 'utf8') => string): string {
  const parts: string[] = []
  const seen = new Set<string>()
  for (const name of spec.modules ?? []) {
    if (typeof name !== 'string' || name.length === 0) {
      throw new Error(`module ${spec.id}: modules must be non-empty strings`)
    }
    if (seen.has(name)) {
      throw new Error(`module ${spec.id}: duplicate composition module ${JSON.stringify(name)}`)
    }
    seen.add(name)
    try {
      parts.push(read(moduleFile(name), 'utf8'))
    } catch (error) {
      throw new Error(`module ${spec.id}: ${String((error as Error).message ?? error)}`)
    }
  }
  return parts.length > 0 ? parts.join('\n') : '[]\n'
}
export function applyModuleConfigs(raw: string, configs: Record<string, Record<string, unknown>> | undefined): string {
  if (configs === undefined || Object.keys(configs).length === 0) return raw
  const doc = parseDocument(raw, { logLevel: 'silent' })
  if (!(doc.contents instanceof YAMLSeq)) return raw
  const rows = doc.contents
  let changed = false
  const mergeInto = (item: YAMLMap, cfg: Record<string, unknown>): boolean => {
    const existingConfig = item.get('config', true)
    let configNode: YAMLMap
    if (existingConfig instanceof YAMLMap) {
      configNode = existingConfig
    } else if (existingConfig === null || existingConfig === undefined) {
      configNode = new YAMLMap()
      item.items.push(new Pair(new Scalar('config'), configNode) as never)
    } else {
      return false
    }
    for (const [key, value] of Object.entries(cfg)) {
      if (value === undefined) configNode.delete(key)
      else configNode.set(key, value)
    }
    return true
  }
  const rowId = (item: YAMLMap): string | undefined => {
    const idNode = item.get('id', true)
    return idNode !== null && typeof idNode === 'object' && 'value' in idNode
      ? String((idNode as { value: unknown }).value)
      : undefined
  }
  for (const item of rows.items) {
    if (!(item instanceof YAMLMap)) continue
    const id = rowId(item)
    const existingConfig = item.get('config', true)
    if (existingConfig instanceof YAMLSeq && id !== undefined && !Object.prototype.hasOwnProperty.call(configs, id)) {
      for (const child of existingConfig.items) {
        if (!(child instanceof YAMLMap)) continue
        const childId = rowId(child)
        if (childId === undefined || !Object.prototype.hasOwnProperty.call(configs, childId)) continue
        if (mergeInto(child, configs[childId]!)) changed = true
      }
      continue
    }
    if (id === undefined || !Object.prototype.hasOwnProperty.call(configs, id)) continue
    if (mergeInto(item, configs[id]!)) changed = true
  }
  return changed ? doc.toString() : raw
}
export function legacyParamModules(spec: ModuleSpec, params: Record<string, unknown>) {
  return spec.capabilities === undefined ? impliedModulesForParams(params, spec.moduleConfigs) : []
}

export function loadCompositionText(spec: ModuleSpec, params: Record<string, unknown>, templateDir?: string,
  read: (file: string, encoding: 'utf8') => string = readFileSync): string {
  let raw: string
  const declarations = parseCapabilities(spec.capabilities, spec.modules)
  let modules = spec.modules ?? (spec.capabilities === undefined ? undefined : [])
  if (Array.isArray(modules)) {
    const declared: string[] = modules
    const extra = [
      ...declarations.flatMap(entry => {
        const id = capabilityDefinition(entry.use).legacy
        return id && entry.mode !== 'disable' ? [id] : []
      }),
      ...legacyParamModules(spec, params),
      ...(spec.capabilities === undefined && (spec.rules?.length ?? 0) > 0 ? ['rule-engine'] : []),
    ].filter((module) => !declared.includes(module))
    if (extra.length > 0) modules = [...declared, ...new Set(extra)]
  }
  if (Array.isArray(modules)) raw = assembleModules({ ...spec, modules }, read)
  else {
    const name = typeof spec.composition === 'string' ? spec.composition : ''
    if (name.includes('\n')) raw = name
    else if (name.startsWith('./')) {
      if (templateDir === undefined) {
        throw new Error(`module ${spec.id}: composition relative path needs a templateDir (${JSON.stringify(name)})`)
      }
      assertModuleAssetReference(name, 'composition')
      const file = join(templateDir, name.slice(2))
      const rootResolved = resolve(templateDir)
      const fileResolved = resolve(file)
      if (fileResolved !== rootResolved && !fileResolved.startsWith(rootResolved + sep)) {
        throw new Error(`module ${spec.id}: composition path escapes template dir (${JSON.stringify(name)})`)
      }
      try {
        assertNoModuleLinks(file)
        raw = read(file, 'utf8')
      } catch (error) {
        throw new Error(`module ${spec.id}: composition file not found (${file}): ${String((error as Error).message ?? error)}`)
      }
    }
    else if (name.length > 0) {
      try {
        raw = read(moduleFile(name), 'utf8')
      } catch (error) {
        throw new Error(`module ${spec.id}: ${String((error as Error).message ?? error)}`)
      }
    } else {
      throw new Error(`module ${spec.id}: no modules list and no composition declared`)
    }
  }
  return raw
}
export function assertCompositionArray(raw: string, spec: ModuleSpec): unknown[] {
  const unresolved = raw.match(/__[A-Za-z0-9_]+__/g)
  if (unresolved !== null) throw new Error(`generated agent.cordis.yml has unresolved variables: ${unresolved.join(', ')}`)
  const parsed = parseYaml(raw, { logLevel: 'silent' })
  if (!Array.isArray(parsed)) throw new Error(`generated agent.cordis.yml is not a YAML array (module ${spec.id})`)
  return parsed
}
