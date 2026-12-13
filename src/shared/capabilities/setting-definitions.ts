import { TOOL_PRESENTATION_MODES } from '../../../engine/capabilities/options.mjs'
import type { InjectionPoint } from './module-configuration.ts'
import { freezeDefinition } from '../../rule-engine/registry/definitions.ts'

export interface EngineParams {
  toolPresentationEnabled?: boolean
  mainToolMode?: string
  subagentToolMode?: string
  gitBashExecutable?: string
  gitBashTimeoutMs?: string
  gitBashMaxOutputBytes?: string
  instructionHintPromoteOn?: string
  instructionHintIncludeSubagents?: boolean
  instructionHintProjectTemplate?: string
  instructionHintGlobalTemplate?: string
  instructionHintSuffixTemplate?: string
  instructionHintMessageTemplate?: string
  modelProvider?: string
  modelName?: string
  subagentModelProvider?: string
  subagentModelName?: string
  modelReasoningEffort?: string
  modelTemperature?: string
  modelMaxTokens?: string
  subagentReasoningEffort?: string
  subagentTemperature?: string
  subagentMaxTokens?: string
  instructionHint?: boolean
  gitBashEnabled?: boolean
  customToolApprovalKinds?: string[] | string
}

export type EngineParamKey = keyof EngineParams

export const ENGINE_PARAM_LABELS_ZH = {
  'param.modelProvider': '模型服务商',
  'param.modelName': '模型',
  'param.subagentModelProvider': '本地子代理请求服务商',
  'param.subagentModelName': '本地子代理请求模型',
  'param.modelReasoningEffort': '思维程度',
  'param.modelTemperature': '采样温度',
  'param.modelMaxTokens': '输出上限',
  'param.subagentReasoningEffort': '子代理思维程度',
  'param.subagentTemperature': '子代理采样温度',
  'param.subagentMaxTokens': '子代理输出上限',
  'param.instructionHint': '指令路径提示',
  'param.gitBashEnabled': '启用 Git Bash 工具',
  'param.customToolApprovalKinds': '执行前需用户批准的工具类型',
  'param.toolPresentationEnabled': '启用工具呈现配置（主/子共用）',
  'param.mainToolMode': '主会话工具呈现模式',
  'param.subagentToolMode': '子代理工具呈现模式',
  'param.gitBashExecutable': 'Git Bash 可执行文件路径',
  'param.gitBashTimeoutMs': 'Git Bash 超时毫秒数',
  'param.gitBashMaxOutputBytes': 'Git Bash 最大输出字节数',
  'param.instructionHintPromoteOn': '指令提示晋升触发',
  'param.instructionHintIncludeSubagents': '指令提示包含子代理',
  'param.instructionHintProjectTemplate': '项目文件提示模板',
  'param.instructionHintGlobalTemplate': '全局文件提示模板',
  'param.instructionHintSuffixTemplate': '附加提示模板',
  'param.instructionHintMessageTemplate': '消息提示模板',
} satisfies Record<`param.${EngineParamKey}`, string>

interface EngineParamValueError {
  key: string
  message: string
}

type ParamRule =
  | { kind: 'boolean' }
  | { kind: 'number'; check: (value: number) => string | undefined }
  | { kind: 'string'; options?: readonly string[] }
  | { kind: 'string-list'; options?: readonly string[] }

const FINITE_NUMBER: (value: number) => string | undefined = (value) =>
  Number.isFinite(value) ? undefined : '必须是有限数字'
const POSITIVE_INTEGER: (value: number) => string | undefined = (value) =>
  Number.isSafeInteger(value) && value > 0 ? undefined : '必须是正整数'

type EngineParamDefinition = ParamRule & {
  card: string
  storageLayer: InjectionPoint
  defaultValue: string | number | boolean | undefined
  module?: { row: string; key?: string }
  audience?: 'main' | 'subagent'
}

export const ENGINE_PARAM_DEFINITIONS: Record<EngineParamKey, EngineParamDefinition> = {
  toolPresentationEnabled: { kind: 'boolean', defaultValue: true, card: 'present-as', storageLayer: 'tool-pipeline', module: { row: 'present-as', key: 'enabled' } },
  mainToolMode: { kind: 'string', options: TOOL_PRESENTATION_MODES, defaultValue: '', card: 'present-as', storageLayer: 'tool-pipeline', audience: 'main', module: { row: 'present-as', key: 'mainMode' } },
  subagentToolMode: { kind: 'string', options: TOOL_PRESENTATION_MODES, defaultValue: '', card: 'present-as', storageLayer: 'tool-pipeline', audience: 'subagent', module: { row: 'present-as', key: 'subagentMode' } },
  modelProvider: { kind: 'string', defaultValue: '', card: 'main-model', storageLayer: 'agent-request' },
  modelName: { kind: 'string', defaultValue: '', card: 'main-model', storageLayer: 'agent-request' },
  subagentModelProvider: { kind: 'string', defaultValue: '', card: 'subagent-model', storageLayer: 'subagent-start' },
  subagentModelName: { kind: 'string', defaultValue: '', card: 'subagent-model', storageLayer: 'subagent-start' },
  modelReasoningEffort: { kind: 'string', defaultValue: '', card: 'main-model', storageLayer: 'agent-request' },
  modelTemperature: { kind: 'number', check: FINITE_NUMBER, defaultValue: '', card: 'main-model', storageLayer: 'agent-request' },
  modelMaxTokens: { kind: 'number', check: POSITIVE_INTEGER, defaultValue: '', card: 'main-model', storageLayer: 'agent-request' },
  subagentReasoningEffort: { kind: 'string', defaultValue: '', card: 'subagent-model', storageLayer: 'subagent-start' },
  subagentTemperature: { kind: 'number', check: FINITE_NUMBER, defaultValue: '', card: 'subagent-model', storageLayer: 'subagent-start' },
  subagentMaxTokens: { kind: 'number', check: POSITIVE_INTEGER, defaultValue: '', card: 'subagent-model', storageLayer: 'subagent-start' },
  instructionHint: { kind: 'boolean', defaultValue: false, card: 'instruction-hint', storageLayer: 'pre-step', module: { row: 'instruction-hint', key: 'enabled' } },
  gitBashEnabled: { kind: 'boolean', defaultValue: true, card: 'tool-git-bash', storageLayer: 'tool-pipeline', module: { row: 'tool-git-bash', key: 'enabled' } },
  customToolApprovalKinds: { kind: 'string-list', options: ['shell', 'http', 'delegate', 'fs', 'ask-user'], defaultValue: '', card: 'tool-config-engine', storageLayer: 'tool-pipeline', module: { row: 'tool-config-engine', key: 'requireApproval' } },
  gitBashExecutable: { kind: 'string', defaultValue: '', card: 'tool-git-bash', storageLayer: 'tool-pipeline', module: { row: 'tool-git-bash', key: 'bashPath' } },
  gitBashTimeoutMs: { kind: 'number', check: POSITIVE_INTEGER, defaultValue: '', card: 'tool-git-bash', storageLayer: 'tool-pipeline', module: { row: 'tool-git-bash', key: 'timeoutMs' } },
  gitBashMaxOutputBytes: { kind: 'number', check: POSITIVE_INTEGER, defaultValue: '', card: 'tool-git-bash', storageLayer: 'tool-pipeline', module: { row: 'tool-git-bash', key: 'maxOutputBytes' } },
  instructionHintPromoteOn: { kind: 'string', options: ['either', 'tool-call', 'assistant-message'], defaultValue: '', card: 'instruction-hint', storageLayer: 'pre-step', module: { row: 'instruction-hint', key: 'promoteOn' } },
  instructionHintIncludeSubagents: { kind: 'boolean', defaultValue: true, card: 'instruction-hint', storageLayer: 'pre-step', module: { row: 'instruction-hint', key: 'includeSubagents' } },
  instructionHintProjectTemplate: { kind: 'string', defaultValue: '', card: 'instruction-hint', storageLayer: 'pre-step', module: { row: 'instruction-hint', key: 'projectTemplate' } },
  instructionHintGlobalTemplate: { kind: 'string', defaultValue: '', card: 'instruction-hint', storageLayer: 'pre-step', module: { row: 'instruction-hint', key: 'globalTemplate' } },
  instructionHintSuffixTemplate: { kind: 'string', defaultValue: '', card: 'instruction-hint', storageLayer: 'pre-step', module: { row: 'instruction-hint', key: 'suffixTemplate' } },
  instructionHintMessageTemplate: { kind: 'string', defaultValue: '', card: 'instruction-hint', storageLayer: 'pre-step', module: { row: 'instruction-hint', key: 'messageTemplate' } },
}

freezeDefinition(ENGINE_PARAM_DEFINITIONS)
export const ENGINE_PARAM_KEYS = Object.keys(ENGINE_PARAM_DEFINITIONS) as EngineParamKey[]

export const LEGACY_PARAMETER_NAMES = new Map<string, EngineParamKey>([
  ['ptcMainMode', 'mainToolMode'],
  ['ptcSubagentMode', 'subagentToolMode'],
  ['presentAsEnabled', 'toolPresentationEnabled'],
  ['customToolRequireApproval', 'customToolApprovalKinds'],
  ['toolGitBashEnabled', 'gitBashEnabled'],
  ['toolGitBashPath', 'gitBashExecutable'],
  ['toolGitBashTimeoutMs', 'gitBashTimeoutMs'],
  ['toolGitBashMaxOutputBytes', 'gitBashMaxOutputBytes'],
])

export function parameterName(key: string): EngineParamKey | undefined {
  return Object.hasOwn(ENGINE_PARAM_DEFINITIONS, key) ? key as EngineParamKey : LEGACY_PARAMETER_NAMES.get(key)
}

export function engineParamList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter((item) => item.length > 0)
  if (typeof value !== 'string') return []
  const text = value.trim()
  const inner = text.startsWith('[') && text.endsWith(']') ? text.slice(1, -1) : text
  return inner.split(',').map((item) => item.trim()).filter(Boolean)
}

export function buildEngineModuleParams(params: Record<string, unknown>): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {}
  for (const key of ENGINE_PARAM_KEYS) {
    const definition = ENGINE_PARAM_DEFINITIONS[key]
    const binding = definition.module
    if (binding === undefined) continue
    let value = params[key]
    if (value === undefined || value === null) continue
    if (definition.kind === 'boolean') value = value === true
    else if (definition.kind === 'string-list') value = engineParamList(value)
    else if (definition.kind === 'string' && (typeof value !== 'string' || value.length === 0)) continue
    else if (definition.kind === 'number') {
      if (typeof value === 'string' && value.trim().length > 0) value = Number(value)
      if (typeof value !== 'number' || definition.check(value) !== undefined) continue
    }
    const config = result[binding.row] ??= {}
    config[binding.key ?? key] = value
  }
  return result
}

export function paramsFromModuleConfigs(configs: Record<string, Record<string, unknown>>, subagentConfigs?: Record<string, Record<string, unknown>>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const key of ENGINE_PARAM_KEYS) {
    const { module: binding, audience } = ENGINE_PARAM_DEFINITIONS[key]
    if (binding === undefined) continue
    const config = audience === 'subagent'
      ? subagentConfigs?.[binding.row] ?? configs[binding.row]
      : configs[binding.row]
    const value = config?.[binding.key ?? key] ?? (binding.row === 'present-as' && audience ? config?.mode : undefined)
    if (value !== undefined) result[key] = value
  }
  return result
}

function validateParamValue(key: string, rule: ParamRule, value: unknown): string | undefined {
  if (value === '') return undefined
  switch (rule.kind) {
    case 'boolean':
      return typeof value === 'boolean' ? undefined : `${key}: 必须是布尔值`
    case 'number': {
      if (value === '') return undefined
      if (typeof value === 'number') {
        if (!Number.isFinite(value)) return `${key}: 必须是有限数字（留空 = 不设置）`
        const reason = rule.check(value)
        return reason === undefined ? undefined : `${key}: ${reason}（留空 = 不设置）`
      }
      if (typeof value === 'string') {
        const text = value.trim()
        if (text.length === 0) return `${key}: 必须是数字（留空 = 不设置）`
        const numeric = Number(text)
        if (Number.isNaN(numeric)) return `${key}: 必须是数字（留空 = 不设置）`
        const reason = rule.check(numeric)
        return reason === undefined ? undefined : `${key}: ${reason}（留空 = 不设置）`
      }
      return `${key}: 必须是数字或数字字符串（留空 = 不设置）`
    }
    case 'string':
      if (typeof value !== 'string') return `${key}: 必须是字符串`
      return value === '' || rule.options === undefined || rule.options.includes(value)
        ? undefined : `${key}: 必须为 ${rule.options.join('/')} 或留空`
    case 'string-list':
      if (typeof value === 'string' || (Array.isArray(value) && value.every((item) => typeof item === 'string'))) {
        return rule.options !== undefined && engineParamList(value).some((item) => !rule.options!.includes(item))
          ? `${key}: 只允许 ${rule.options.join('/')}` : undefined
      }
      return `${key}: 必须是字符串或字符串数组`
  }
}

export function validateEngineParamValues(overrides: Record<string, unknown>): EngineParamValueError[] {
  const errors: EngineParamValueError[] = []
  const names = new Set<EngineParamKey>()
  for (const [key, value] of Object.entries(overrides)) {
    const name = parameterName(key)
    if (name === undefined) {
      errors.push({ key, message: `${key}: 未知参数键，请按当前参数定义更新模块` })
      continue
    }
    if (names.has(name)) errors.push({ key, message: `请只使用一种写法声明参数 ${name}` })
    names.add(name)
    if (value === undefined || value === null) continue
    const message = validateParamValue(key, ENGINE_PARAM_DEFINITIONS[name], value)
    if (message !== undefined) errors.push({ key, message })
  }
  return errors
}
