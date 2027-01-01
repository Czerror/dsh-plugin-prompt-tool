import { isAbsolute } from 'node:path'
import { capabilityDefinition, moduleDefaults, type CapabilityDeclaration } from '../shared/capabilities/catalog.ts'
import { impliedModulesForParams, type ModuleFacts } from '../shared/capabilities/module-configuration.ts'
import { buildEngineModuleParams, ENGINE_PARAM_DEFINITIONS, parameterName, paramsFromModuleConfigs } from '../shared/capabilities/setting-definitions.ts'
import { readModuleLayerSettings } from './module-layer-settings.ts'
import { isEditableModuleDir, resolveModuleDir } from './module-dirs.ts'
import { loadModuleMetadataSpec } from './module-spec.ts'
import type { ModuleSpec } from './module-spec.ts'
import { validateModuleSource } from './module-composition.ts'
import { userDeclarations } from './module-capability-compat.ts'

export function resolveModuleParams(spec: ModuleSpec): Record<string, unknown> {
  const params = { ...spec.globalParams, ...readModuleLayerSettings(spec) }
  for (const [key, value] of Object.entries(params)) {
    const name = parameterName(key)
    if (name && ENGINE_PARAM_DEFINITIONS[name].kind === 'boolean' && (value === 'on' || value === 'off')) {
      params[key] = value === 'on'
    }
  }
  return params
}

function declaredConfig(base: Record<string, unknown>, declaration?: CapabilityDeclaration) {
  if (!declaration || declaration.mode === 'disable') return { ...base, enabled: false }
  const config = { ...base, ...declaration.with }
  if (Array.isArray(base.requireApproval) && Array.isArray(declaration.with?.requireApproval)) {
    config.requireApproval = [...new Set([...base.requireApproval, ...declaration.with.requireApproval])]
  }
  return config
}

export function resolveModuleFacts(
  spec: ModuleSpec,
  params: Record<string, unknown>,
  editable = false,
): ModuleFacts {
  const declaredModules = validateModuleSource(spec)
  if (declaredModules === null) {
    return { declaredModules: null, effectiveModules: null, rowIds: [], disabledRows: [], sourceMode: 'unknown', editable: false }
  }
  const declarations = userDeclarations(spec)
  const ids = new Set(declaredModules)
  const enabled = new Set(declaredModules)
  for (const declaration of declarations) {
    if (declaration.mode === 'disable') continue
    const id = capabilityDefinition(declaration.use).legacy
    if (id) ids.add(id)
    enabled.add(id ?? declaration.use)
  }
  if (spec.capabilities === undefined) {
    for (const id of impliedModulesForParams(params, spec.moduleConfigs)) ids.add(id)
    if (spec.rules?.length) ids.add('rule-engine')
  }
  const rowIds = [...ids]
  const disabledRows: string[] = []
  const effectiveConfigs: Record<string, Record<string, unknown>> = {}
  const windows = process.platform === 'win32'
  for (const id of rowIds) {
    enabled.add(id)
    if (id === 'tool-git-bash' && !windows || id === 'persistent-shell-posix' && windows || id === 'tool-bash-disabled') disabledRows.push(id)
    const config = moduleDefaults(id)
    if (config) effectiveConfigs[id] = config
  }
  if (spec.capabilities === undefined && spec.customTools?.length) enabled.add('tool-config-engine')
  const effectiveModules = [...enabled].filter(id => !disabledRows.includes(id))
  const byModule = new Map<string, CapabilityDeclaration[]>()
  for (const declaration of declarations) {
    const id = capabilityDefinition(declaration.use).legacy
    if (!id) continue
    const group = byModule.get(id) ?? []
    group.push(declaration)
    byModule.set(id, group)
    if (id === 'instruction-hint') effectiveConfigs[id] = { ...effectiveConfigs[id], enabled: true }
  }
  for (const [id, config] of Object.entries(spec.moduleConfigs ?? {})) {
    effectiveConfigs[id] = { ...effectiveConfigs[id], ...config }
  }
  const generated = buildEngineModuleParams(params)
  for (const [id, config] of Object.entries(generated)) {
    effectiveConfigs[id] = { ...effectiveConfigs[id], ...config }
  }
  let subagentConfigs: ModuleFacts['subagentConfigs']
  for (const [id, group] of byModule) {
    const base = effectiveConfigs[id] ?? {}
    effectiveConfigs[id] = declaredConfig(base, group.find(row => row.audience !== 'subagent'))
    if (group[0]?.audience) {
      subagentConfigs ??= {}
      subagentConfigs[id] = declaredConfig(base, group.find(row => row.audience === 'subagent'))
    }
  }
  return { declarations, declaredModules, declaredCapabilities: [...byModule.keys()], effectiveModules, rowIds, disabledRows,
    sourceMode: 'explicit', editable, effectiveConfigs, subagentConfigs }
}

export function effectiveModuleParams(params: Record<string, unknown>, facts: ModuleFacts): Record<string, unknown> {
  return { ...params, ...paramsFromModuleConfigs(facts.effectiveConfigs ?? {}, facts.subagentConfigs) }
}

export const moduleFactsView = (facts: ModuleFacts): ModuleFacts => ({
  declaredModules: facts.declaredModules,
  declaredCapabilities: facts.declaredCapabilities,
  effectiveModules: facts.effectiveModules,
  rowIds: facts.rowIds,
  sourceMode: facts.sourceMode,
  editable: facts.editable,
})

export function readModuleFacts(target: string, moduleRoot?: string): ModuleFacts {
  const dir = isAbsolute(target) ? target : resolveModuleDir(target, moduleRoot)
  const spec = loadModuleMetadataSpec(dir)
  return resolveModuleFacts(spec, resolveModuleParams(spec), isEditableModuleDir(dir))
}
