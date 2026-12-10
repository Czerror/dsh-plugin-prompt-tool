import { ENGINE_PARAM_DEFINITIONS, ENGINE_PARAM_KEYS, type EngineParamKey } from './engine-params.ts'

export function engineGroupParamKeys(id: string): readonly EngineParamKey[] {
  return ENGINE_PARAM_KEYS.filter((key) => ENGINE_PARAM_DEFINITIONS[key].card === id)
}

export type ModuleSourceMode = 'explicit' | 'composition' | 'official' | 'unknown'

export const MODULE_TOOL_NAMES = {
  import: 'module_import', rulesRead: 'module_rules_read', rulesEdit: 'module_rules_edit',
  fileRead: 'module_file_read', fileAppend: 'module_file_append', manifest: 'module_manifest', variables: 'module_variables',
  soulLedger: 'soul_ledger', soulState: 'soul_state', search: 'module_search', open: 'module_open',
} as const
export const MODULE_TOOL_CAPABILITIES: Readonly<Record<string, string>> = {
  [MODULE_TOOL_NAMES.import]: 'module-import-tools',
  [MODULE_TOOL_NAMES.rulesRead]: 'module-rule-tools', [MODULE_TOOL_NAMES.rulesEdit]: 'module-rule-tools',
  [MODULE_TOOL_NAMES.fileRead]: 'module-file-tools', [MODULE_TOOL_NAMES.fileAppend]: 'module-file-tools',
  [MODULE_TOOL_NAMES.manifest]: 'module-manifest-tools',
  [MODULE_TOOL_NAMES.variables]: 'module-variable-tools',
  [MODULE_TOOL_NAMES.soulLedger]: 'soul-ledger',
  [MODULE_TOOL_NAMES.soulState]: 'soul-ledger',
  [MODULE_TOOL_NAMES.search]: 'retrieval', [MODULE_TOOL_NAMES.open]: 'retrieval',
}

export type InjectionPoint =
  | 'pre-step'
  | 'system-section'
  | 'runtime-context'
  | 'agent-request'
  | 'llm-stream'
  | 'tool-pipeline'
  | 'turn-stop'
  | 'subagent-start'
  | 'subagent-end'


export const INJECTION_POINT_ORDER: readonly InjectionPoint[] = [
  'pre-step',
  'system-section',
  'runtime-context',
  'agent-request',
  'llm-stream',
  'tool-pipeline',
  'turn-stop',
  'subagent-start',
  'subagent-end',
]

export interface ModuleFacts {
  declaredModules: string[] | null
  effectiveModules: string[] | null
  rowIds: string[]
  disabledRows?: string[]
  sourceMode: ModuleSourceMode
  editable: boolean
  effectiveConfigs?: Record<string, Record<string, unknown>>
}

export const OFFICIAL_RECIPE_ROWS = Object.freeze(['filesystem-editor', 'persistent-shell-posix', 'tool-bash-disabled']) as readonly string[];

export interface ModuleCapability {
  id: string
  moduleKeys: readonly string[]
  rowIds: readonly string[]
  displayLayer: InjectionPoint
  relatedLayers?: readonly InjectionPoint[]
  ownSection?: {
    key: string
    skeleton: Readonly<Record<string, unknown>>
  }
}

export const MODULE_CAPABILITIES: readonly ModuleCapability[] = [
  { id: 'instruction-hint', moduleKeys: ['instruction-hint'], rowIds: ['instruction-hint'], displayLayer: 'pre-step' },
  { id: 'present-as', moduleKeys: ['present-as'], rowIds: ['present-as'], displayLayer: 'tool-pipeline' },
  ...[...new Set(Object.values(MODULE_TOOL_CAPABILITIES))].map(id => ({ id, moduleKeys: [id], rowIds: [id], displayLayer: 'tool-pipeline' as const })),
  { id: 'tool-config-engine', moduleKeys: ['tool-config-engine'], rowIds: ['tool-config-engine'], displayLayer: 'tool-pipeline' },
  { id: 'tool-git-bash', moduleKeys: ['tool-git-bash'], rowIds: ['tool-git-bash'], displayLayer: 'tool-pipeline' },
] as const

export interface EngineEditorGroup {
  id: string
  displayLayer: InjectionPoint
  relatedLayers?: readonly InjectionPoint[]
  hook: string
}

export const ENGINE_EDITOR_GROUPS: readonly EngineEditorGroup[] = [
  { id: 'prompt-defaults', displayLayer: 'pre-step', hook: 'pre-step' },
  { id: 'persona', displayLayer: 'system-section', relatedLayers: ['runtime-context'], hook: 'system-section' },
  { id: 'variables', displayLayer: 'runtime-context', hook: 'runtime-context' },
  { id: 'main-model', displayLayer: 'agent-request', hook: 'agent-request' },
  { id: 'subagent-model', displayLayer: 'agent-request', hook: 'agent-request' },
  { id: 'custom-tools', displayLayer: 'tool-pipeline', hook: 'tool-pipeline' },
] as const

export const ENGINE_EDITOR_GROUP_MAP: readonly EngineEditorGroup[] = [
  ...MODULE_CAPABILITIES.map(({ id, displayLayer, relatedLayers }) => ({ id, displayLayer, relatedLayers, hook: displayLayer })),
  ...ENGINE_EDITOR_GROUPS,
]

export interface EngineRecipe {
  id: string
  capabilities: readonly string[]
  initialParams?: Readonly<Record<string, unknown>>
}

export const ENGINE_RECIPES: readonly EngineRecipe[] = []

export function moduleCapability(id: string): ModuleCapability | undefined {
  return MODULE_CAPABILITIES.find((capability) => capability.id === id)
}


export function engineRecipe(id: string): EngineRecipe | undefined {
  return ENGINE_RECIPES.find((recipe) => recipe.id === id)
}

export function impliedModulesForParams(
  params: Readonly<Record<string, unknown>> | undefined | null,
  moduleConfigs: Readonly<Record<string, unknown>> | undefined | null,
): string[] {
  const implied = new Set<string>()
  const add = (capability: ModuleCapability | undefined): void => {
    if (capability === undefined) return
    for (const module of capability.moduleKeys) implied.add(module)
  }
  const addRow = (rowId: string): void => {
    const capability = MODULE_CAPABILITIES.find((item) => item.rowIds.includes(rowId) || item.moduleKeys.includes(rowId))
    if (capability !== undefined) add(capability)
    else if (ENGINE_PARAM_KEYS.some((key) => ENGINE_PARAM_DEFINITIONS[key].module?.row === rowId)) implied.add(rowId)
  }
  if (params !== undefined && params !== null) {
    for (const key of ENGINE_PARAM_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(params, key)) continue
      const definition = ENGINE_PARAM_DEFINITIONS[key]
      if (definition.module !== undefined) addRow(definition.module.row)
      else add(moduleCapability(definition.card))
    }
  }
  if (moduleConfigs !== undefined && moduleConfigs !== null) {
    for (const rowId of Object.keys(moduleConfigs)) {
      addRow(rowId)
    }
  }
  return [...implied]
}

export function enabledRowIds(facts: ModuleFacts): string[] {
  const disabled = new Set(facts.disabledRows ?? [])
  return [...new Set([...(facts.effectiveModules ?? []), ...facts.rowIds])].filter(id => !disabled.has(id))
}

export function isModuleCapabilityDeclared(id: string, facts: ModuleFacts | undefined): boolean {
  if (facts === undefined || facts.sourceMode !== 'explicit') return false
  const capability = moduleCapability(id)
  if (capability === undefined) return false
  const modules = facts.declaredModules
  if (modules === null) return false
  return capability.moduleKeys.some((key) => modules.includes(key))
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
