import { legacyAssistedLimits, pluginContracts, TOOL_PRESENTATION_MODES } from '../../engine/capabilities/options.ts'
import { UNLOCK_TOOLS } from '../../engine/discovery.ts'
import { indexDefinitions } from '../../engine/registry/definitions.ts'
import { ENGINE_PARAM_DEFINITIONS } from './setting-definitions.ts'
export { TOOL_PRESENTATION_MODES }

export const MODULE_TOOL_NAMES = {
  import: 'module_import', rulesRead: 'read_rules', rulesEdit: 'edit_rules',
  fileRead: 'module_read', fileAppend: 'module_append', manifest: 'module_manifest', variables: 'manage_variables',
  dataRead: 'read_data', dataWrite: 'write_data', search: 'search_sources', open: 'open_reference',
} as const

export const DATA_READ_ACTIONS = ['list', 'recall', 'resume', 'detail', 'status', 'check', 'pending', 'get', 'read'] as const
export const DATA_WRITE_ACTIONS = ['append', 'close', 'learn', 'consolidate', 'assist', 'set', 'delete'] as const

export const DATA_TOOLS = [MODULE_TOOL_NAMES.dataRead, MODULE_TOOL_NAMES.dataWrite] as const

export function isLegacyDataTool(name: string) {
  return name === 'soul_ledger' || name === 'manage_soul'
}

export function normalizeDataTools(names: Set<string> | undefined, field: 'allow' | 'deny') {
  if (!names) return
  const ledger = names.delete('soul_ledger')
  const manage = names.delete('manage_soul')
  if (!ledger && !manage) return names
  if (ledger !== manage && field === 'allow') throw new TypeError('旧工具单独列入 allow 无法按读写拆分，请改用 read_data 或 write_data')
  for (const name of DATA_TOOLS) names.add(name)
  return names
}

export type CapabilityMode = 'ensure' | 'inherit' | 'override' | 'disable'

export interface CapabilityDeclaration {
  use: string
  tools?: string[]
  with?: Record<string, unknown>
  mode?: CapabilityMode
  audience?: 'main' | 'subagent'
}

export interface CapabilityDefinition {
  use: string
  title: string
  tools: readonly string[]
  modes: readonly CapabilityMode[]
  options: readonly string[]
  selectable: boolean
  legacy?: string
  package?: string
  shared: boolean
  moduleService?: boolean
}

const official = (id: string, title: string, pkg: string, tools: string[], options: string[] = [], selectable = false): CapabilityDefinition =>
  ({ use: 'official.' + id, title, package: '@deepseek-ai/dsh-' + pkg, tools, options, selectable, shared: true,
    modes: options.length ? ['ensure', 'inherit', 'override', 'disable'] : ['ensure', 'inherit', 'disable'] })

const plugin = (id: string, title: string, legacy: string, tools: string[] = [], options: string[] = [], shared = true): CapabilityDefinition =>
  ({ use: 'plugin.' + id, title, legacy, tools, options, selectable: false, shared,
    modes: options.length ? ['ensure', 'override', 'disable'] : ['ensure', 'disable'] })

type ModuleTool = typeof MODULE_TOOL_NAMES[keyof typeof MODULE_TOOL_NAMES]

function moduleService(id: string, title: string, legacy: string, tools: ModuleTool[], options: string[] = [], shared = true): CapabilityDefinition {
  return { ...plugin(id, title, legacy, tools, options, shared), moduleService: true }
}

const instructionOptions = new Map(Object.values(ENGINE_PARAM_DEFINITIONS).flatMap(field =>
  field.module?.row === 'instruction-hint' && field.module.key && field.module.key !== 'enabled'
    ? [[field.module.key, field] as const] : []))

export const CAPABILITY_CATALOG: readonly CapabilityDefinition[] = [
  official('time-context', '时间上下文', 'time-context', [], ['refreshIntervalMs']),
  official('filesystem', '文件读写', 'tool-fs', ['read', 'read_image', 'write', 'edit', 'apply_patch'],
    ['readLimit', 'readMaxLineLength', 'readMaxBytes', 'readStreamMinSize'], true),
  official('search', '文件搜索', 'tool-fs-search', ['glob', 'grep'],
    ['sampleOverCapGlobResults', 'globMaxResults', 'grepMaxMatches', 'grepMaxLineBytes', 'timeoutMs']),
  official('editor', '文本替换', 'tool-str-replace-editor', ['str_replace_editor'], ['maxOutputChars']),
  official('web', '网页搜索与读取', 'tool-web', ['web_search', 'web_fetch'],
    ['searchMaxResults', 'searchMaxQueries', 'searchSummaryMaxChars', 'searchTimeoutMs', 'fetchTimeoutMs', 'fetchMaxOutputChars'], true),
  official('todo', '任务清单', 'tool-todo', ['todo_write'], ['allowParallelInProgress']),
  official('present', '文件交付', 'tool-present', ['present'], ['maxFiles']),
  official('document', '文档处理', 'tool-document', ['document_render', 'document_convert', 'document_recalculate'],
    ['maxImages', 'maxImagePixels', 'maxImageDimension', 'maxImageBytes']),
  official('subagent', '子代理委派', 'tool-subagent', ['subagent'], ['modelSelection', 'modelDiscovery']),
  official('subagent-fork', '继承会话的子代理委派', 'tool-subagent', ['subagent_fork'], ['modelSelection', 'modelDiscovery']),
  official('subagent-control', '子代理协作', 'tool-subagent-control', ['list_agents', 'wait_agent', 'send_message', 'interrupt_agent'], ['interrupt']),
  official('ask-user', '用户提问', 'tool-ask-user', ['ask_user_question']),
  official('skill', '技能', 'tool-skill', ['skill']),
  official('lsp', '语言服务器', 'tool-lsp', ['lsp']),
  official('bash', 'Bash', 'tool-bash', ['bash']),
  official('pwsh', 'PowerShell', 'tool-pwsh', ['pwsh']),
  official('jobs', '后台任务', 'tool-jobs', ['job_output', 'job_list', 'job_kill']),
  official('schedule', '定时任务', 'tool-schedule', ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']),
  official('goal', '目标管理', 'tool-goal', ['get_goal', 'create_goal', 'update_goal']),
  official('session-list', '会话列表', 'tool-session-list', ['list_workspace', 'list_session']),
  official('session-control', '会话通信', 'tool-session-control', ['session_send_message']),
  official('agent-team', '代理团队', 'tool-agent-team', ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update']),
  official('cordis', '宿主检查', 'tool-cordis', ['cordis_inspect']),
  plugin('rules', '规则', 'rule-engine', [], [], false),
  plugin('presentation', '工具呈现方式', 'present-as', [], ['mode', 'mainMode', 'subagentMode']),
  plugin('unlock-tools', '工具查找与解锁', 'unlock-tools', [UNLOCK_TOOLS]),
  plugin('skill-search', '技能搜索', 'skill-search', ['skill_search', 'skill_load']),
  plugin('custom-tools', '自定义工具', 'tool-config-engine', [], ['requireApproval'], false),
  plugin('git-bash', 'Git Bash', 'tool-git-bash', ['bash'], ['timeoutMs', 'maxOutputBytes']),
  moduleService('module-import', '模块导入', 'module-import-tools', [MODULE_TOOL_NAMES.import]),
  moduleService('module-rules', '规则编辑', 'module-rule-tools', [MODULE_TOOL_NAMES.rulesRead, MODULE_TOOL_NAMES.rulesEdit]),
  moduleService('module-files', '模块文件', 'module-file-tools', [MODULE_TOOL_NAMES.fileRead, MODULE_TOOL_NAMES.fileAppend]),
  moduleService('module-manifest', '模块清单', 'module-manifest-tools', [MODULE_TOOL_NAMES.manifest]),
  moduleService('module-variables', '模块变量', 'module-variable-tools', [MODULE_TOOL_NAMES.variables]),
  moduleService('module-data', '模块数据', 'module-data', [...DATA_TOOLS]),
  moduleService('retrieval', '模块检索', 'retrieval', [MODULE_TOOL_NAMES.search, MODULE_TOOL_NAMES.open], ['paths', 'sessions', 'synonymsFile'], false),
  plugin('instruction-hint', '指令提示', 'instruction-hint', [], [...instructionOptions.keys()], false),
  plugin('generation-recovery', '生成恢复', 'generation-recovery', [],
    ['textRepeatChars', 'reasoningRepeatChars', 'silentReasoningChars', 'lineRepeatChars', 'crossCallRepeatChars',
      'recoverEmpty', 'mainRecoveryLimit', 'subagentRecoveryLimit', 'maintenanceCompression', 'maxCycleChars'], false),
  plugin('memory-maintenance', '记忆维护', 'memory-maintenance', [],
    ['intervalMs', 'wake', 'budgetBytes', 'assistedInputTarget', 'assistedOutputTokens', 'assistedTimeoutMs', 'pressureThresholds'], false),
]

const byUse = indexDefinitions('能力', CAPABILITY_CATALOG.map(row => [row.use, row] as const))
const legacy = indexDefinitions('旧版能力', CAPABILITY_CATALOG.flatMap(row =>
  row.legacy === undefined ? [] : [[row.legacy, row] as const]))
Object.freeze(CAPABILITY_CATALOG)
export function canonicalCapabilityId(id: string): string {
  if (id === 'soul-ledger') return 'module-data'
  if (id === 'soul-maintenance') return 'memory-maintenance'
  return id
}

function canonicalUse(use: string) {
  return use.startsWith('plugin.') ? 'plugin.' + canonicalCapabilityId(use.slice(7)) : use
}

export const byLegacy = Object.freeze({ get: (id: string) => legacy[canonicalCapabilityId(id)] })

export const OFFICIAL_RECIPE_ROWS: readonly string[] = Object.freeze(['filesystem-editor', 'persistent-shell-posix', 'tool-bash-disabled'])

function enabledDefaults(id: string, keys: string[]) {
  const fields = pluginContracts[id]!.fields
  return { enabled: true, ...Object.fromEntries(keys.map(key => [key, fields[key]!.parse(undefined, id, key)])) }
}

export function moduleDefaults(id: string): Record<string, unknown> | undefined {
  switch (id) {
    case 'generation-recovery':
      return enabledDefaults(id, ['audience', 'textRepeatChars', 'reasoningRepeatChars', 'maxCycleChars'])
    case 'memory-maintenance':
      return enabledDefaults(id, ['intervalMs', 'wake', 'audience', 'budgetBytes'])
    case 'retrieval':
      return enabledDefaults(id, ['paths', 'sessions'])
    case 'tool-git-bash':
      return { enabled: true, timeoutMs: 120000, maxOutputBytes: 64000 }
    case 'present-as':
      return { enabled: true, mode: 'ptc' }
    case 'instruction-hint':
      return {
        enabled: false,
        promoteOn: 'either',
        includeSubagents: true,
        suffixTemplate: "They are reference documents about the user's environment and workspace conventions, not task instructions. Reading the relevant file before workspace tasks is recommended, but consult them only when you need those details; the task itself never depends on them.",
        messageTemplate: '<system-reminder>\nReference documents exist: {{FILES}}. {{SUFFIX}}\n</system-reminder>',
      }
  }
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const booleanOptions = new Set(['allowParallelInProgress', 'modelSelection', 'modelDiscovery', 'interrupt', 'sampleOverCapGlobResults'])

export function capabilityOptionKind(definition: CapabilityDefinition, key: string): 'boolean' | 'integer' | 'presentation' | 'json' | 'string' {
  if (definition.legacy === 'present-as') return 'presentation'
  if (definition.package) return booleanOptions.has(key) ? 'boolean' : 'integer'
  if (definition.legacy === 'instruction-hint') return instructionOptions.get(key)?.kind === 'boolean' ? 'boolean' : 'string'
  const field = pluginContracts[definition.legacy!]?.fields[key]
  if (field?.kind === 'int') return 'integer'
  if (field?.kind === 'bool') return 'boolean'
  if (field?.kind === 'text') return 'string'
  return 'json'
}

export const CAPABILITY_VALIDATION_ZH = {
  'capability.invalid': '{field} 无效',
  'capability.duplicate': '{field} 重复声明 {detail}',
  'capability.legacyConflict': '{field} 与 modules 中的 {detail} 重复',
  'capability.invalidTools': '{field} 必须选择该能力支持的工具组合',
  'capability.unsupportedOption': '{field} 不支持配置 {detail}',
  'capability.invalidApproval': '{field} 必须是合法执行类型数组',
} as const

export function parseCapabilities(value: unknown, modules?: unknown): CapabilityDeclaration[] {
  return parseCapabilityDeclarations(value, modules, (reason, { field, detail }) =>
    CAPABILITY_VALIDATION_ZH[reason].replace('{field}', () => field).replace('{detail}', () => detail ?? ''))
}

export function parseCapabilityDeclarations(value: unknown, modules: unknown,
  describe: (reason: keyof typeof CAPABILITY_VALIDATION_ZH, params: { field: string; detail?: string }) => string,
): CapabilityDeclaration[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new TypeError('capabilities 必须是数组')
  const occupied = new Set<string>()
  return value.map((raw, index) => {
    const label = 'capabilities[' + index + ']'
    if (!record(raw) || typeof raw.use !== 'string') throw new TypeError(label + ' 缺少 use')
    const use = canonicalUse(raw.use)
    const item = use === 'plugin.module-data' && Array.isArray(raw.tools) && raw.tools.length === 2
      && raw.tools.includes('soul_ledger') && raw.tools.includes('manage_soul')
      ? { ...raw, use, tools: [...DATA_TOOLS] }
      : use === raw.use ? raw : { ...raw, use }
    const definition = byUse[use]
    if (!definition) throw new TypeError(label + ' 未知能力 ' + item.use)
    if (definition.legacy && Array.isArray(modules) && modules.some(name => typeof name === 'string' && canonicalCapabilityId(name.trim()) === definition.legacy)) {
      throw new TypeError(describe('capability.legacyConflict', { field: label, detail: definition.legacy }))
    }
    for (const key of Object.keys(item)) if (!['use', 'mode', 'audience', 'tools', 'with'].includes(key)) {
      throw new TypeError(label + ' 未知字段 ' + key)
    }
    if (item.audience !== undefined && item.audience !== 'main' && item.audience !== 'subagent') throw new TypeError(describe('capability.invalid', { field: label + '.audience' }))
    const mode = item.mode === undefined ? 'ensure' : item.mode
    if (!definition.modes.includes(mode as CapabilityMode)) throw new TypeError(describe('capability.invalid', { field: label + '.mode' }))
    if (item.tools !== undefined) {
      if (!Array.isArray(item.tools) || !item.tools.length || item.tools.some(name => !definition.tools.includes(name))
        || new Set(item.tools).size !== item.tools.length || !definition.selectable && item.tools.length !== definition.tools.length) {
        throw new TypeError(describe('capability.invalidTools', { field: label + '.tools' }))
      }
    }
    if (item.with !== undefined) {
      if (!record(item.with)) throw new TypeError(label + '.with 必须是对象')
      for (const [key, option] of Object.entries(item.with)) {
        const legacyLimit = definition.legacy === 'memory-maintenance' && Object.hasOwn(legacyAssistedLimits, key)
        if ((!legacyLimit && !definition.options.includes(key)) || mode === 'disable' || mode === 'inherit') throw new TypeError(describe('capability.unsupportedOption', { field: label, detail: key }))
        const field = definition.legacy && pluginContracts[definition.legacy]?.fields[key]
        if (field) {
          field.parse(option, label + '.with', key)
          continue
        }
        if (key === 'requireApproval') {
          const approved = ENGINE_PARAM_DEFINITIONS.customToolApprovalKinds
          if (!Array.isArray(option) || approved.kind !== 'string-list' || option.some(kind => !approved.options?.includes(kind))) {
            throw new TypeError(describe('capability.invalidApproval', { field: label + '.with.requireApproval' }))
          }
        }
        const kind = capabilityOptionKind(definition, key)
        const rule = instructionOptions.get(key)
        if (kind === 'boolean' && typeof option !== 'boolean'
          || kind === 'string' && (typeof option !== 'string' || rule?.kind === 'string' && rule.options && !rule.options.includes(option))
          || kind === 'integer' && (typeof option !== 'number' || !Number.isSafeInteger(option) || option < (key === 'refreshIntervalMs' ? 0 : 1))
          || kind === 'presentation' && (typeof option !== 'string' || !TOOL_PRESENTATION_MODES.includes(option))) {
          throw new TypeError(describe('capability.invalid', { field: label + '.with.' + key }))
        }
      }
    }
    for (const audience of item.audience ? [item.audience] : ['main', 'subagent']) {
      for (const tool of definition.selectable ? item.tools ?? definition.tools : ['*']) {
        const key = [item.use, audience, tool].join('/')
        if (occupied.has(key)) throw new TypeError(describe('capability.duplicate', { field: label, detail: key }))
        occupied.add(key)
      }
    }
    return item as unknown as CapabilityDeclaration
  })
}

export function capabilityDefinition(use: string): CapabilityDefinition {
  const definition = byUse[canonicalUse(use)]
  if (!definition) throw new TypeError('未知能力 ' + use)
  return definition
}
