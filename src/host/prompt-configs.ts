import { assertRuleId } from '../../engine/rule-spec.mjs'
import type { RuleDefinition } from '../shared/rules.ts'

export const PROMPT_CONFIG_SPEC_ENUMS = {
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

export const MODEL_RULE_IDS = { main: 'param-model-params', subagent: 'param-subagent-model-params' } as const

export function modelRequestRules(params: Record<string, unknown>): RuleDefinition[] {
  const patchOf = (prefix: 'model' | 'subagent'): Record<string, unknown> => {
    const patch: Record<string, unknown> = {}
    const effort = params[`${prefix}ReasoningEffort`]
    const temperature = params[`${prefix}Temperature`]
    const maxTokens = params[`${prefix}MaxTokens`]
    if (typeof effort === 'string' && effort.trim().length > 0) patch.reasoningEffort = effort.trim()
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
  const mainPatch = patchOf('model')
  if (typeof params.modelProvider === 'string' && params.modelProvider.trim().length > 0
    && typeof params.modelName === 'string' && params.modelName.trim().length > 0) {
    mainPatch.provider = params.modelProvider.trim()
    mainPatch.model = params.modelName.trim()
  }
  add('模型参数（主对话）', 'main', mainPatch)
  const subagentPatch = patchOf('subagent')
  if (typeof params.subagentModelProvider === 'string' && params.subagentModelProvider.trim().length > 0
    && typeof params.subagentModelName === 'string' && params.subagentModelName.trim().length > 0) {
    subagentPatch.provider = params.subagentModelProvider.trim()
    subagentPatch.model = params.subagentModelName.trim()
  }
  add('模型参数（子代理）', 'subagent', subagentPatch)
  return rules
}
