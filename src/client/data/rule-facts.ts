import { ruleFacts as engineRuleFacts } from '../../../engine/rule-facts.mjs'
import type { RuleAudience, RuleFacts } from '../../../engine/rule-facts.mjs'
import type { RuleDefinition } from '../../shared/rules.ts'

export type { RuleFacts }

export function ruleFacts(rule: RuleDefinition): RuleFacts {
  const facts = engineRuleFacts(rule)
  return facts.audiences !== undefined && facts.audiences.size === 0
    ? { ...facts, audiences: undefined }
    : facts
}

export function factsVisibleTo(facts: RuleFacts, audience: RuleAudience): boolean {
  return facts.audiences === undefined || facts.audiences.size === 0 || facts.audiences.has(audience)
}
