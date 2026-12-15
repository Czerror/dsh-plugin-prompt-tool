import { isAbsolute } from 'node:path'
import { capabilityDefinition, moduleDefaults, type CapabilityDeclaration } from '../shared/capabilities/catalog.ts'
import { impliedModulesForParams, type ModuleFacts, type ModuleSourceMode } from '../shared/capabilities/module-configuration.ts'
import { buildEngineModuleParams, paramsFromModuleConfigs } from '../shared/capabilities/setting-definitions.ts'
import { readModuleLayerSettings } from './module-layer-settings.ts'
import { isEditableModuleDir, resolveModuleDir } from './module-dirs.ts'
import { loadModuleMetadataSpec } from './module-spec.ts'
import type { ModuleSpec } from './module-spec.ts'
import { validateModuleSource, type CompositionReader } from './module-composition.ts'
import { userDeclarations } from './module-capability-compat.ts'

function normalizeParam(value: unknown): unknown {
  if (value === 'on') return true
  if (value === 'off') return false
  return value
}
export function resolveModuleParams(spec: ModuleSpec, runtime: Record<string, unknown>): Record<string, unknown> {
  const params: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(spec.globalParams ?? {})) {
    params[key] = normalizeParam(value)
  }
  for (const [key, value] of Object.entries(readModuleLayerSettings(spec))) {
    params[key] = normalizeParam(value)
  }
  for (const [key, value] of Object.entries(runtime)) {
    if (value !== undefined) params[key] = value
  }
  if (typeof params.promptText !== 'string' || params.promptText.length === 0) {
    params.promptText = typeof runtime.promptText === 'string' ? runtime.promptText : ''
  }
  return params
}

function rowDisabled(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false
  if (value === true) return true
  if (typeof value !== 'string') throw new TypeError(`组合行 disabled 必须是布尔或 process.platform 比较，收到 ${typeof value}`)
  const text = value.trim()
  const match = /^process\.platform\s*(===|!==)\s*['"]([^'"]+)['"]$/.exec(text)
  if (match === null) throw new TypeError(`组合行 disabled 表达式不受支持：${JSON.stringify(text)}；只支持 true/false 与 process.platform ===/!==`)
  return match[1] === '===' ? process.platform === match[2] : process.platform !== match[2]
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
  templateDir?: string,
  editable = false,
  readComposition?: CompositionReader,
): ModuleFacts {
  const declarations = userDeclarations(spec)
  const declaredModules = Array.isArray(spec.modules)
    ? [...new Set(spec.modules.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim()))]
    : spec.capabilities === undefined ? null : []
  const sourceMode: ModuleSourceMode = declaredModules !== null
    ? 'explicit'
    : typeof spec.composition === 'string' && spec.composition.trim().length > 0
      ? 'composition'
      : 'unknown'
  let effectiveModules: string[] | null = null
  if (sourceMode === 'unknown') {
    return { declaredModules, effectiveModules: null, rowIds: [], disabledRows: [], sourceMode, editable: false }
  }

  let composition
  try {
    composition = validateModuleSource(declaredModules ? { ...spec, modules: declaredModules } : spec, templateDir, readComposition)
  } catch {
    return { declaredModules, effectiveModules: null, rowIds: [], disabledRows: [], sourceMode: 'unknown', editable: false }
  }
  const rowIds: string[] = []
  const disabledRows: string[] = []
  const disabledSet = new Set<string>()
  const seenRows = new Set<string>()
  const defaults = new Map<string, Record<string, unknown>>()
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (value === null || typeof value !== 'object') return
    const record = value as Record<string, unknown>
    if (typeof record.id === 'string' && record.id.length > 0) {
      if (!seenRows.has(record.id)) {
        seenRows.add(record.id)
        rowIds.push(record.id)
      }
      if (rowDisabled(record.disabled) && !disabledSet.has(record.id)) {
        disabledSet.add(record.id)
        disabledRows.push(record.id)
      }
      if (record.config !== null && typeof record.config === 'object' && !Array.isArray(record.config)) {
        defaults.set(record.id, { ...(record.config as Record<string, unknown>) })
      }
    }
    for (const child of Object.values(record)) visit(child)
  }
  if ('rows' in composition) {
    visit(composition.rows)
  } else {
    const ids = new Set(composition.modules)
    if (declaredModules !== null) {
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
      for (const id of ids) enabled.add(id)
      if (spec.capabilities === undefined && spec.customTools?.length) enabled.add('tool-config-engine')
      effectiveModules = [...enabled]
    }
    const windows = process.platform === 'win32'
    for (const id of ids) {
      rowIds.push(id)
      if (id === 'tool-git-bash' && !windows || id === 'persistent-shell-posix' && windows || id === 'tool-bash-disabled') disabledRows.push(id)
      const config = moduleDefaults(id)
      if (config) defaults.set(id, config)
    }
    if (effectiveModules) effectiveModules = effectiveModules.filter(id => !disabledRows.includes(id))
  }
  const effectiveConfigs: Record<string, Record<string, unknown>> = Object.fromEntries(defaults)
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
    sourceMode, editable: editable && sourceMode === 'explicit', effectiveConfigs, subagentConfigs }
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
  return resolveModuleFacts(spec, resolveModuleParams(spec, {}), dir, isEditableModuleDir(dir))
}
