import type { RuleAction, RuleDefinition } from '../shared/rules.ts'
import type { PromptConfigSpec } from './prompt-configs.ts'

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

const RULE_LEVEL_KEYS = ['name', 'enabled', 'group', 'groupScope', 'exclusive', 'sequence', 'fieldSources', 'origin'] as const

function assertConvertible(config: PromptConfigSpec): void {
  if (!record(config) || typeof config.id !== 'string' || config.id.length === 0) throw new TypeError('旧提示词配置必须有 id')
  if (config.strategy === 'custom-fallback') {
    throw new TypeError(`规则 ${config.id} 的 custom-fallback 策略已退役：请使用规则条件与 static 正文`)
  }
}

export function promptConfigToRule(config: PromptConfigSpec): RuleDefinition {
  assertConvertible(config)
  const layer = config.layer ?? 'pre-step'
  const payload = structuredClone(config) as PromptConfigSpec & Record<string, unknown>
  for (const key of RULE_LEVEL_KEYS) delete payload[key]
  payload.layer = layer
  const inject: RuleAction = { id: 'inject', kind: 'inject-text', config: payload }
  return {
    id: config.id,
    layer: layer as RuleDefinition['layer'],
    ...(config.name === undefined ? {} : { name: config.name }),
    ...(config.enabled === undefined ? {} : { enabled: config.enabled }),
    ...(config.group === undefined ? {} : { group: config.group }),
    ...(config.groupScope === undefined ? {} : { groupScope: config.groupScope }),
    ...(config.exclusive === undefined ? {} : { exclusive: config.exclusive }),
    then: [inject],
  }
}
