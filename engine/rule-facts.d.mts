import type { RuleAudience } from './audience.mjs'
export type { RuleAudience }

export interface RuleFacts {
  /** undefined = 无法静态收窄，调用方按两个受众处理。 */
  audiences: Set<RuleAudience> | undefined
  contextActivation: boolean
}
export function ruleFacts(rule: unknown): RuleFacts
