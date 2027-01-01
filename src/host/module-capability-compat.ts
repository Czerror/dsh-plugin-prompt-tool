import { byLegacy, canonicalCapabilityId, isLegacyDataTool, capabilityDefinition, parseCapabilities, type CapabilityDeclaration } from '../shared/capabilities/catalog.ts'
import { enabledRowIds, MODULE_TOOL_CAPABILITIES, OFFICIAL_RECIPE_ROWS, type ModuleFacts } from '../shared/capabilities/module-configuration.ts'
import { LEGACY_PARAMETER_NAMES } from '../shared/capabilities/setting-definitions.ts'
import { modelRequestRules } from './prompt-configs.ts'
import type { ModuleSpec } from './module-spec.ts'

export function enabledRuleAudiences(spec: ModuleSpec) {
  const definitions = spec.capabilities?.filter(row => row.use === 'plugin.rules') ?? []
  const audiences = new Set<'main' | 'subagent'>(['main', 'subagent'])
  if (!definitions.length) {
    if (spec.capabilities !== undefined && !spec.modules?.some(id => typeof id === 'string' && id.trim() === 'rule-engine')) audiences.clear()
    return audiences
  }
  for (const audience of audiences) {
    const row = definitions.find(item => !item.audience || item.audience === audience)
    if (!row || row.mode === 'disable') audiences.delete(audience)
  }
  return audiences
}

export function userDeclarations(spec: ModuleSpec): CapabilityDeclaration[] {
  return parseCapabilities(spec.capabilities, spec.modules)
}

export function usesSkillFallback(id: string, capabilities: ModuleSpec['capabilities']) {
  return id === 'skill-surface' || (id !== 'tool-surface' && capabilities === undefined)
}

export function runtimeDeclarations(spec: ModuleSpec, facts: ModuleFacts, warnings?: string[]): CapabilityDeclaration[] {
  const entries = [...(facts.declarations ?? userDeclarations(spec))]
  const explicit = new Set(entries.map(row => row.use))
  for (const id of new Set([...(facts.disabledRows ?? []), ...enabledRowIds(facts)])) {
    if (OFFICIAL_RECIPE_ROWS.includes(id)) warnings?.push('模块 ' + spec.id + ' 声明了旧版官方组合 ' + id + '，沿用会话预设。如需补齐工具请显式声明 capabilities。')
    const definition = byLegacy.get(id)
    if (definition && !explicit.has(definition.use)) entries.push({ use: definition.use })
  }
  if (usesSkillFallback(spec.id, spec.capabilities)
    && !entries.some(row => row.use === 'plugin.skill-search')) entries.push({ use: 'plugin.skill-search' })
  if (!warnings) return entries
  for (const settings of Object.values(spec.layerSettings ?? {})) {
    for (const key of Object.keys(settings)) {
      const name = LEGACY_PARAMETER_NAMES.get(key)
      if (name) warnings.push(`模块 ${spec.id} 的参数 ${key} 已弃用，请使用 ${name}。`)
    }
  }
  return entries
}

export function editableDeclarations(spec: ModuleSpec, facts: ModuleFacts, params: Record<string, unknown>) {
  const modules = facts.declaredModules ?? []
  const capabilities = runtimeDeclarations(spec, facts).filter(row => {
    if ((facts.declarations ?? spec.capabilities)?.some(entry => entry.use === row.use)) return true
    const id = capabilityDefinition(row.use).legacy
    return id && !modules.includes(id) && facts.effectiveConfigs?.[id]?.enabled !== false
  })
  if (spec.capabilities === undefined && !modules.includes('rule-engine') && modelRequestRules(params).length && !capabilities.some(row => row.use === 'plugin.rules')) {
    capabilities.push({ use: 'plugin.rules' })
  }
  return { modules, capabilities }
}

export function legacyToolRows(source: Record<string, unknown>, tools: unknown[]) {
  if (source.capabilities !== undefined || !tools.length) return
  if (!Array.isArray(source.modules)) throw new Error('当前预设缺少 modules 数组，不能自动装配工具模块')
  const rows = new Set([...source.modules, 'tool-config-engine'])
  const declared = new Set(source.modules.map(canonicalCapabilityId))
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object' || !('execute' in tool)) continue
    if ('enabled' in tool && tool.enabled === false) continue
    const action = tool.execute
    if (!action || typeof action !== 'object' || !('kind' in action) || action.kind !== 'delegate') continue
    if (!('tool' in action) || typeof action.tool !== 'string') continue
    const id = isLegacyDataTool(action.tool) ? 'module-data' : MODULE_TOOL_CAPABILITIES[action.tool]
    if (typeof id === 'string' && !declared.has(id)) rows.add(id)
  }
  return [...rows]
}
