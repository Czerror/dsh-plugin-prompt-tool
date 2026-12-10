import type { ComposedPreStepSources } from '../pre-step-source.mjs'
import type { SoulReminderFact } from '../rule-runtime.mjs'
import type { WarnOnce } from '../shared.mjs'

type Outcome = 'hit' | 'miss' | 'disabled' | 'unavailable' | 'error'
type Predicate = (subject: Record<string, unknown>) => unknown
type Rule = {
  id: string
  enabled?: boolean
  when?: Predicate
  subagentAvailable?(entry: Entry, frame: RuleFrame): boolean
  resultTextAvailable?(entry: Entry, frame: RuleFrame): boolean
}
type Entry = {
  id?: string
  rule?: Rule
  action?: object
  ruleActionId?: string
  actionWhen?: Predicate
  bypassRuleWhen?: boolean
}
type Reminder = SoulReminderFact & { moduleId: string; predicate: Predicate }
type Decision = { hit: boolean; outcome: Outcome; reminders?: Reminder[] }

export interface RuleFrame {
  channel: string
  args: readonly unknown[]
  subject: Record<string, unknown>
  decisions: Map<Rule, Decision>
  actionDecisions: Set<object>
  actionOutcomes: Map<object, Outcome>
  reminders: Map<object, Reminder[]>
  frozenActionMatches?: Map<object, boolean>
  ignoreDelegationLimitsDependency?: boolean
  ignoreMessageShapeGuardsDependency?: boolean
  ignoreReadLimitsDependency?: boolean
  ignoreRepeatCompactionDependency?: boolean
  ignoreSubagentDependency?: boolean
  warnOnce: WarnOnce
  onOutcome?: ComposedPreStepSources['report']
}

export function ruleFrame(channel: string, args: readonly unknown[], warnOnce?: WarnOnce, ctx?: unknown, onOutcome?: ComposedPreStepSources['report']): RuleFrame
export function ruleMatches(rule: Rule | undefined, frame: RuleFrame): boolean
export function actionMatches(entry: Entry, frame: RuleFrame): boolean
export function actionSoulReminder(entry: Entry, frame: RuleFrame): Reminder | undefined
export function recheckSoulReminder(entry: Entry, frame: RuleFrame, expected?: Reminder): boolean
