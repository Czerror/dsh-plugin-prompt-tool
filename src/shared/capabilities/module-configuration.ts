import { ENGINE_PARAM_DEFINITIONS, ENGINE_PARAM_KEYS, type EngineParamKey } from './setting-definitions.ts'

import type { RuleLayer as InjectionPoint } from '../../engine/registry/injection-layers.ts'
import { CAPABILITY_CATALOG, canonicalCapabilityId, type CapabilityDeclaration } from './catalog.ts'
export { MODULE_TOOL_NAMES, OFFICIAL_RECIPE_ROWS } from './catalog.ts'

export const fillOnlyTemplate = (row?: string, option?: string) =>
  row === 'instruction-hint' && (option === 'projectTemplate' || option === 'globalTemplate')

export function engineGroupParamKeys(id: string): readonly EngineParamKey[] {
  return ENGINE_PARAM_KEYS.filter((key) => {
    const { card, module } = ENGINE_PARAM_DEFINITIONS[key]
    return card === id && !fillOnlyTemplate(module?.row, module?.key)
  })
}

export type ModuleSourceMode = 'explicit' | 'composition' | 'official' | 'unknown'

export const MODULE_TOOL_CAPABILITIES: Readonly<Record<string, string>> = Object.freeze(Object.fromEntries(
  CAPABILITY_CATALOG.filter(row => row.moduleService).flatMap(row => row.tools.map(name => [name, row.legacy!])),
))

export { RULE_LAYER_ORDER as INJECTION_POINT_ORDER, type RuleLayer as InjectionPoint } from '../../engine/registry/injection-layers.ts'

export interface ModuleFacts {
  declarations?: CapabilityDeclaration[]
  declaredModules: string[] | null
  declaredCapabilities?: readonly string[]
  effectiveModules: string[] | null
  rowIds: string[]
  disabledRows?: string[]
  sourceMode: ModuleSourceMode
  editable: boolean
  effectiveConfigs?: Record<string, Record<string, unknown>>
  subagentConfigs?: Record<string, Record<string, unknown>>
}

interface ModuleCapability {
  id: string
  displayLayer: InjectionPoint
}

export const MODULE_CAPABILITIES: readonly ModuleCapability[] = [
  { id: 'instruction-hint', displayLayer: 'pre-step' },
  { id: 'present-as', displayLayer: 'tool-pipeline' },
  ...[...new Set(Object.values(MODULE_TOOL_CAPABILITIES))].map(id => ({ id, displayLayer: 'tool-pipeline' as const })),
  { id: 'tool-config-engine', displayLayer: 'tool-pipeline' },
  { id: 'tool-git-bash', displayLayer: 'tool-pipeline' },
]

export interface EngineEditorGroup {
  id: string
  displayLayer: InjectionPoint
  relatedLayers?: readonly InjectionPoint[]
  hook: string
}

const ENGINE_EDITOR_GROUPS: readonly EngineEditorGroup[] = [
  { id: 'prompt-defaults', displayLayer: 'pre-step', hook: 'pre-step' },
  { id: 'persona', displayLayer: 'system-section', relatedLayers: ['runtime-context'], hook: 'system-section' },
  { id: 'variables', displayLayer: 'runtime-context', hook: 'runtime-context' },
  { id: 'main-model', displayLayer: 'agent-request', hook: 'agent-request' },
  { id: 'subagent-model', displayLayer: 'agent-request', hook: 'agent-request' },
  { id: 'custom-tools', displayLayer: 'tool-pipeline', hook: 'tool-pipeline' },
] as const

export const ENGINE_EDITOR_GROUP_MAP: readonly EngineEditorGroup[] = [
  ...MODULE_CAPABILITIES.map(({ id, displayLayer }) => ({ id, displayLayer, hook: displayLayer })),
  ...ENGINE_EDITOR_GROUPS,
]

export function moduleCapability(id: string): ModuleCapability | undefined {
  return MODULE_CAPABILITIES.find((capability) => capability.id === id)
}

export function impliedModulesForParams(
  params: Readonly<Record<string, unknown>> | undefined | null,
  moduleConfigs: Readonly<Record<string, unknown>> | undefined | null,
): string[] {
  const implied = new Set<string>()
  if (params) {
    for (const key of ENGINE_PARAM_KEYS) {
      if (!Object.hasOwn(params, key)) continue
      const { module, card } = ENGINE_PARAM_DEFINITIONS[key]
      if (module) implied.add(module.row)
      else if (moduleCapability(card)) implied.add(card)
    }
  }
  for (const key of Object.keys(moduleConfigs ?? {})) {
    const id = canonicalCapabilityId(key)
    if (moduleCapability(id) || ENGINE_PARAM_KEYS.some(key => ENGINE_PARAM_DEFINITIONS[key].module?.row === id)) implied.add(id)
  }
  return [...implied]
}

export function enabledRowIds(facts: ModuleFacts): string[] {
  const disabled = new Set(facts.disabledRows ?? [])
  return [...new Set([...(facts.effectiveModules ?? []), ...facts.rowIds])].filter(id => !disabled.has(id))
}

export function isModuleCapabilityDeclared(id: string, facts: ModuleFacts | undefined): boolean {
  return facts?.sourceMode === 'explicit'
    && (facts.declaredModules?.includes(id) === true || facts.declaredCapabilities?.includes(id) === true)
}

export function validateCustomToolIdentities(tools: readonly unknown[]): string[] {
  const errors: string[] = []
  const ids = new Map<string, number>()
  const names = new Map<string, number>()
  for (const [index, value] of tools.entries()) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      errors.push(`customTools[${index}] 必须是对象`)
      continue
    }
    const record = value as Record<string, unknown>
    const id = typeof record.id === 'string' ? record.id.trim() : ''
    if (id.length === 0) {
      errors.push(`customTools[${index}].id 必须是非空字符串`)
      continue
    }
    const name = typeof record.name === 'string' && record.name.trim().length > 0 ? record.name.trim() : id
    const previousId = ids.get(id)
    if (previousId !== undefined) errors.push(`customTools[${index}].id 与 customTools[${previousId}] 重复：${id}`)
    else ids.set(id, index)
    const previousName = names.get(name)
    if (previousName !== undefined) errors.push(`customTools[${index}].name 与 customTools[${previousName}] 重复：${name}`)
    else names.set(name, index)
  }
  return errors
}
