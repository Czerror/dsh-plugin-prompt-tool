import { isAbsolute } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { capabilityDefinition, parseCapabilities, type CapabilityDeclaration } from '../shared/capabilities/catalog.ts'
import type { ModuleFacts, ModuleSourceMode } from '../shared/capabilities/module-configuration.ts'
import { buildEngineModuleParams as buildModuleConfigsFromParams, paramsFromModuleConfigs } from '../shared/capabilities/setting-definitions.ts'
import { readModuleLayerSettings } from './module-layer-settings.ts'
import { isEditableModuleDir, resolveModuleDir } from './module-dirs.ts'
import { loadModuleMetadataSpec } from './module-spec.ts'
import type { ModuleSpec } from './module-spec.ts'
import { applyModuleConfigs, legacyParamModules, loadCompositionText } from './module-composition.ts'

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
export { buildModuleConfigsFromParams }
export function rowDisabled(value: unknown): boolean {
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
  readComposition?: Parameters<typeof loadCompositionText>[3],
): ModuleFacts {
  const declarations = parseCapabilities(spec.capabilities, spec.modules)
  const declaredModules = Array.isArray(spec.modules)
    ? [...new Set(spec.modules.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim()))]
    : spec.capabilities === undefined ? null : []
  const sourceMode: ModuleSourceMode = declaredModules !== null
    ? 'explicit'
    : typeof spec.composition === 'string' && spec.composition.trim().length > 0
      ? 'composition'
      : 'unknown'
  const effectiveModules = sourceMode === 'explicit'
    ? [...(declaredModules ?? [])]
    : null
  if (sourceMode === 'unknown') {
    return { declaredModules, effectiveModules: null, rowIds: [], disabledRows: [], sourceMode, editable: false }
  }

  let raw: string
  try {
    const factsSpec = sourceMode === 'explicit' && declaredModules !== null
      ? { ...spec, modules: declaredModules }
      : spec
    raw = loadCompositionText(factsSpec, params, templateDir, readComposition)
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
  let parsed: unknown
  try {
    parsed = parseYaml(raw, { logLevel: 'silent' })
  } catch {
    return { declaredModules, effectiveModules: null, rowIds: [], disabledRows: [], sourceMode: 'unknown', editable: false }
  }
  visit(parsed)
  if (effectiveModules !== null) {
    for (const declaration of declarations) {
      const id = capabilityDefinition(declaration.use).legacy ?? declaration.use
      if (declaration.mode !== 'disable' && !effectiveModules.includes(id)) effectiveModules.push(id)
    }
    for (const module of legacyParamModules(spec, params)) {
      if (!effectiveModules.includes(module)) effectiveModules.push(module)
    }
    if (rowIds.includes('rule-engine') && !effectiveModules.includes('rule-engine')) {
      effectiveModules.push('rule-engine')
    }
    if (spec.capabilities === undefined && Array.isArray(spec.customTools) && spec.customTools.length > 0 && !effectiveModules.includes('tool-config-engine')) {
      effectiveModules.push('tool-config-engine')
    }
    for (const id of disabledRows) {
      const index = effectiveModules.indexOf(id)
      if (index >= 0) effectiveModules.splice(index, 1)
    }
  }
  const effectiveConfigs: Record<string, Record<string, unknown>> = {}
  for (const [id, config] of defaults) effectiveConfigs[id] = config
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
  const generated = buildModuleConfigsFromParams(params)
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
  return { declaredModules, declaredCapabilities: [...byModule.keys()], effectiveModules, rowIds, disabledRows,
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

export function renderComposition(spec: ModuleSpec, runtime: Record<string, unknown>, templateDir?: string,
  read?: (file: string, encoding: 'utf8') => string): string {
  const params = resolveModuleParams(spec, runtime)
  const merged: Record<string, Record<string, unknown>> = buildModuleConfigsFromParams(params)
  for (const [id, cfg] of Object.entries(spec.moduleConfigs ?? {})) {
    merged[id] = { ...cfg, ...merged[id] }
  }
  const raw = loadCompositionText(spec, resolveModuleParams(spec, {}), templateDir, read)
  return applyModuleConfigs(raw, merged)
}
