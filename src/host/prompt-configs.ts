import { assertRuleId } from '../engine/compile/rule-definition.ts'
import type { RuleDefinition } from '../shared/rules.ts'

const PROMPT_CONFIG_SPEC_ENUMS = {
  configKind: ['ordered', 'anchor'],
  role: ['user'],
  position: ['after-user', 'before-all', 'after-all'],
  dedupe: ['session', 'batch', 'none'],
  promotion: ['none', 'main', 'include-subagents'],
  audience: ['main', 'subagent'],
  modelScope: ['all', 'pro', 'flash'],
  mergeMode: ['separate', 'merged'],
} as const

type SpecEnum<K extends keyof typeof PROMPT_CONFIG_SPEC_ENUMS> = (typeof PROMPT_CONFIG_SPEC_ENUMS[K])[number]

export interface PromptConfigSpec {
  id: string
  name?: string
  enabled?: boolean
  strategy?: string
  layer?: string
  configKind?: SpecEnum<'configKind'>
  order?: number
  role?: SpecEnum<'role'>
  group?: string
  groupScope?: 'module' | 'cross-module'
  exclusive?: boolean
  position?: SpecEnum<'position'>
  dedupe?: SpecEnum<'dedupe'>
  promotion?: SpecEnum<'promotion'>
  audience?: SpecEnum<'audience'> | null
  modelScope?: SpecEnum<'modelScope'>
  sourceKind?: string
  form?: string
  summary?: string
  identity?: { field: 'plugin'; value: string }
  text?: string
  texts?: string[]
  mergeMode?: SpecEnum<'mergeMode'>
  templateFile?: string
  fill?: string
  variables?: Record<string, string>
  params?: Record<string, unknown>
}

export function assertSafeConfigId(id: string): void {
  assertRuleId(id)
  if (id.startsWith('_')) throw new Error('规则 id 不得以下划线开头（保留命名空间）')
}

const MODEL_RULE_IDS = { main: 'param-model-params', subagent: 'param-subagent-model-params' } as const

export const legacyModelKeys = {
  main: ['modelProvider', 'modelName', 'modelReasoningEffort'],
  subagent: ['subagentModelProvider', 'subagentModelName', 'subagentReasoningEffort'],
}

export function modelRequestRules(params: Record<string, unknown>, warnings?: string[]): RuleDefinition[] {
  const configured = (keys: string[]) => keys.filter(key => typeof params[key] === 'string' && params[key].trim().length > 0)
  const main = configured(legacyModelKeys.main)
  const subagent = configured(legacyModelKeys.subagent)
  if (main.length >= 2 || main.includes('modelReasoningEffort')) warnings?.push(main.join('、') + ' 未生效，请在宿主会话中选择模型和推理强度。')
  if (subagent.length) warnings?.push(subagent.join('、') + ' 未生效，请在宿主授权子代理模型，并通过 official.subagent 的 modelSelection 在委派时选择。')
  const patchOf = (prefix: 'model' | 'subagent'): Record<string, unknown> => {
    const patch: Record<string, unknown> = {}
    const temperature = params[`${prefix}Temperature`]
    const maxTokens = params[`${prefix}MaxTokens`]
    const temp = typeof temperature === 'string' ? Number(temperature.trim()) : temperature
    if (typeof temp === 'number' && Number.isFinite(temp) && String(temperature).trim().length > 0) patch.temperature = temp
    const tokens = typeof maxTokens === 'string' ? Number(maxTokens.trim()) : maxTokens
    if (typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens > 0 && String(maxTokens).trim().length > 0) patch.maxTokens = tokens
    return patch
  }
  const rules: RuleDefinition[] = []
  const add = (name: string, audience: 'main' | 'subagent', patch: Record<string, unknown>): void => {
    if (Object.keys(patch).length > 0) rules.push({
      id: MODEL_RULE_IDS[audience], name, layer: 'agent-request', if: { scope: { audience } },
      then: [{ id: 'request', kind: 'request-params', patch }],
    })
  }
  add('模型参数（主对话）', 'main', patchOf('model'))
  add('模型参数（子代理）', 'subagent', patchOf('subagent'))
  return rules
}
