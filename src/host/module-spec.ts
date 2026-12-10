import { lstatSync } from 'node:fs'
import { basename, resolve, sep } from 'node:path'
import type { RuleDefinition } from '../shared/rules.ts'
import { enableTablePath, enabledModuleIds, readGlobalLayerSettingsSafe } from './config-store.ts'
import { freezeModuleValue, loadModuleDefinition, readNamedModuleMeta } from './module-slices.ts'
import { revisionOf } from './module-write.ts'
import { readModuleLayerSettings } from './module-layer-settings.ts'
import { userModulesDir } from './module-dirs.ts'

export interface ModuleSpec {
  id: string
  name: string
  order?: number
  description?: string
  version: string
  engineCompat: string
  meta?: Record<string, unknown>
  content?: { presetText?: string; agentsText?: string }
  modules?: string[]
  ruleRevisions?: Record<string, string>
  composition?: string
  params?: Record<string, unknown>
  layerSettings?: Record<string, Record<string, unknown>>
  globalParams?: Record<string, unknown>
  variables?: Record<string, string>
  customTools?: unknown[]
  /** @deprecated */
  triggers?: unknown[]
  variablesEnabled?: boolean
  contextActivationRecursive?: boolean
  /** @deprecated */
  promptConfigs?: unknown[]
  configOrder?: Record<string, number>
  rules?: RuleDefinition[]
  moduleConfigs?: Record<string, Record<string, unknown>>
  upstream?: Record<string, unknown>
}
const moduleSpecCache = new Map<string, { revision: string; spec: ModuleSpec }>()

export function invalidateModuleSpec(dir: string): void {
  moduleSpecCache.delete(dir)
}
function withGlobalParams(spec: ModuleSpec, dir: string): ModuleSpec {
  const inUserRoot = resolve(dir).startsWith(resolve(userModulesDir()) + sep)
  if (!inUserRoot && !enabledModuleIds(userModulesDir()).includes(spec.id)) return spec
  const { params } = readGlobalLayerSettingsSafe(userModulesDir())
  if (Object.keys(params).length === 0) return spec
  return { ...spec, globalParams: params }
}

export function readRuntimeModuleSpec(dir: string, previous?: ReturnType<typeof loadModuleDefinition>) {
  const snapshot = loadModuleDefinition(dir, previous)
  const { rules: _rules, variables: _variables, ...inputs } = snapshot.source
  const local = { ...inputs, id: inputs.id ?? basename(dir), rules: snapshot.rules,
    ruleRevisions: Object.fromEntries(Object.entries(snapshot.revisions.rules).map(([id, revision]) => [id, `${revision}:${snapshot.revisions.settings}`])),
    configOrder: snapshot.configOrder, variables: snapshot.variables, variablesEnabled: snapshot.variablesEnabled } as unknown as ModuleSpec
  const params = readModuleLayerSettings(local)
  if (local.layerSettings !== undefined || local.params !== undefined) local.params = params
  const spec = freezeModuleValue(withGlobalParams(local, dir))
  const signature = revisionOf(JSON.stringify([dir, inputs, snapshot.revisions.settings, Object.values(snapshot.revisions.rules)]))
  return { spec, snapshot, generation: snapshot.revision, signature: revisionOf(signature + JSON.stringify(spec.globalParams ?? {})) }
}

export function loadModuleMetadataSpec(dir: string): ModuleSpec {
  const { source } = readNamedModuleMeta(dir)
  const spec = { ...source, id: source.id ?? basename(dir) } as ModuleSpec
  if (spec.layerSettings !== undefined || spec.params !== undefined) spec.params = readModuleLayerSettings(spec)
  return withGlobalParams(spec, dir)
}

export function loadModuleSpec(dir: string, verifyRevision?: (revision: string) => void): ModuleSpec {
  const snapshot = loadModuleDefinition(dir)
  verifyRevision?.(snapshot.revision)
  const cached = moduleSpecCache.get(dir)
  if (cached?.revision === snapshot.revision) return withGlobalParams(structuredClone(cached.spec), dir)
  const parsed = { ...snapshot.source, id: snapshot.source.id ?? basename(dir), rules: snapshot.rules,
    ruleRevisions: Object.fromEntries(Object.entries(snapshot.revisions.rules).map(([id, revision]) => [id, `${revision}:${snapshot.revisions.settings}`])),
    configOrder: snapshot.configOrder, variables: snapshot.variables, variablesEnabled: snapshot.variablesEnabled } as unknown as ModuleSpec
  const params = readModuleLayerSettings(parsed)
  if (parsed.layerSettings !== undefined || parsed.params !== undefined) parsed.params = params
  moduleSpecCache.set(dir, { revision: snapshot.revision, spec: structuredClone(parsed) })
  return withGlobalParams(parsed, dir)
}

export function readModulesRevision(moduleRoot: string, ids: readonly string[]): string {
  const parts = [JSON.stringify(ids)]
  const stamp = (file: string): void => {
    try {
      const info = lstatSync(file, { bigint: true })
      parts.push(`${file}:${info.dev}:${info.ino}:${info.ctimeNs}:${info.mtimeNs}:${info.size}`)
    } catch {
      parts.push(`${file}:missing`)
    }
  }
  stamp(enableTablePath(moduleRoot))
  if (moduleRoot !== userModulesDir()) stamp(enableTablePath(userModulesDir()))
  return parts.join('|')
}

export const asString = (value: unknown, fallback = ''): string => {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return fallback
  return String(value)
}
