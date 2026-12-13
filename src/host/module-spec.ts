import { lstatSync } from 'node:fs'
import { basename, resolve, sep } from 'node:path'
import { freezeDefinition } from '../rule-engine/registry/definitions.ts'
import type { CapabilityDeclaration } from '../shared/capabilities/catalog.ts'
import type { RuleDefinition } from '../shared/rules.ts'
import { enableTablePath, enabledModuleIds, readGlobalLayerSettingsSafe } from './config-store.ts'
import type { ModuleDeployment } from './config-store.ts'
import { loadModuleDefinition, readNamedModuleMeta } from './module-slices.ts'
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
  capabilities?: CapabilityDeclaration[]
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

function withGlobalParams(spec: ModuleSpec, dir: string, { source, params }: ModuleDeployment): ModuleSpec {
  if (Object.keys(params).length === 0) return spec
  const root = userModulesDir()
  if (!resolve(dir).startsWith(resolve(root) + sep) && !enabledModuleIds(root, source).includes(spec.id)) return spec
  return { ...spec, globalParams: params }
}

function moduleSpec(dir: string, source: Record<string, unknown>): ModuleSpec {
  const spec = { ...structuredClone(source), id: source.id ?? basename(dir) } as ModuleSpec
  if (spec.layerSettings !== undefined || spec.params !== undefined) spec.params = readModuleLayerSettings(spec)
  return spec
}

function definitionSpec(dir: string, inputs: Record<string, unknown>, snapshot: ReturnType<typeof loadModuleDefinition>): ModuleSpec {
  const local = moduleSpec(dir, inputs)
  local.rules = snapshot.rules
  local.ruleRevisions = Object.fromEntries(Object.entries(snapshot.revisions.rules).map(([id, revision]) => [id, `${revision}:${snapshot.revisions.settings}`]))
  local.configOrder = snapshot.configOrder
  local.variables = snapshot.variables
  local.variablesEnabled = snapshot.variablesEnabled
  return withGlobalParams(local, dir, readGlobalLayerSettingsSafe(userModulesDir()))
}

export function readRuntimeModuleSpec(dir: string, previous?: ReturnType<typeof loadModuleDefinition>) {
  const snapshot = loadModuleDefinition(dir, previous)
  const { rules: _rules, variables: _variables, ...inputs } = snapshot.source
  const spec = freezeDefinition(definitionSpec(dir, inputs, snapshot))
  const signature = revisionOf(JSON.stringify([dir, inputs, snapshot.revisions.settings, Object.values(snapshot.revisions.rules)]))
  return { spec, snapshot, generation: snapshot.revision, signature: revisionOf(signature + JSON.stringify(spec.globalParams ?? {})) }
}

export function readModuleMetadata(dir: string, deployment: ModuleDeployment) {
  const { source, declaredKeys, settings } = readNamedModuleMeta(dir)
  return { spec: withGlobalParams(moduleSpec(dir, source), dir, deployment), declaredKeys, hasRule: (id: string) => settings?.rules.has(id) === true }
}

export function loadModuleMetadataSpec(dir: string): ModuleSpec {
  return readModuleMetadata(dir, readGlobalLayerSettingsSafe(userModulesDir())).spec
}

export function loadModuleSpec(dir: string, verifyRevision?: (revision: string) => void): ModuleSpec {
  const snapshot = loadModuleDefinition(dir)
  verifyRevision?.(snapshot.revision)
  return moduleSpecFromSnapshot(snapshot)
}

export function moduleSpecFromSnapshot(snapshot: ReturnType<typeof loadModuleDefinition>): ModuleSpec {
  const { rules: _rules, variables: _variables, ...inputs } = snapshot.source
  return definitionSpec(snapshot.dir, inputs, snapshot)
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
