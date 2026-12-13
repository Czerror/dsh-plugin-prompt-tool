import type { Context } from '@deepseek-ai/cordis'
import type { RulePlan } from './rule-spec.mjs'

export function createProcessHostControls(ctx: Context, record: (record: {
  moduleId: string; ruleId: string; actionId: string; channel: string;
  definitionRevision?: string; outcome: 'hit' | 'unavailable';
  identityOutcome: 'matched' | 'condition-unavailable'; reason: string;
}) => void): {
  publish(id: string, item: { rules: RulePlan } | null, isActive: () => boolean): Promise<void>
  retain(ids: readonly string[], enabledRules?: ReadonlyMap<string, ReadonlySet<string>>): Promise<void[]> | undefined
  withdraw(): void
  dispose(): Promise<void>
}
