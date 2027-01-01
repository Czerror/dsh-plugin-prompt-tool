import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AssembleContext } from '@deepseek-ai/dsh-system-prompt'
import type { ConditionInput, Reminder } from '../compile/condition-tree.ts'
import type { WarnOnce } from '../shared.ts'
import type { HostDependency } from './host-dependencies.ts'
import { subjectOf } from './subject.ts'
import { UNAVAILABLE } from './availability.ts'
import { hostDependenciesAvailable } from './host-dependencies.ts'

export type { Reminder }
export type Outcome = 'hit' | 'miss' | 'disabled' | 'unavailable' | 'error'
export type Predicate = ((input: ConditionInput) => unknown) & { memoryReminders?: Reminder[] }
export interface Rule {
  id: string
  enabled?: boolean
  when?: Predicate
  subagentAvailable?(entry: Entry, frame: RuleFrame): boolean
  resultTextAvailable?(entry: Entry, frame: RuleFrame): boolean
  hostDependencies?: Map<string, HostDependency[]>
}
export interface Entry {
  id?: string
  rule?: Rule
  action?: object
  ruleActionId?: string
  actionWhen?: Predicate
  takeAssembly?(context: AssembleContext): boolean
  bypassRuleWhen?: boolean
}
export type Decision = { hit: boolean; outcome: Outcome; reminders?: Reminder[] }
export interface RuleFrame {
  channel: string
  args: readonly unknown[]
  subject: ConditionInput & { agent?: Agent }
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
  subagentConflicts?: Set<string>
  resultTextDependencies?: Set<string>
  warnOnce: WarnOnce
  onOutcome?: (rule: Rule | undefined, channel: string, outcome: Outcome) => void
}

export function ruleFrame(channel: string, args: readonly unknown[], warnOnce: WarnOnce = () => {}, ctx?: unknown, onOutcome?: RuleFrame['onOutcome']): RuleFrame {
  return { channel, args, subject: subjectOf(channel, args, warnOnce, ctx), decisions: new Map(), actionDecisions: new Set(), actionOutcomes: new Map(), reminders: new Map(), warnOnce, onOutcome }
}

function classifyOutcome(decided: unknown): Outcome {
  return decided === true ? 'hit' : decided === UNAVAILABLE ? 'unavailable' : 'miss'
}

function report(frame: RuleFrame, rule: Rule | undefined, outcome: Outcome) {
  try { frame.onOutcome?.(rule, frame.channel, outcome) } catch {}
}

function decideRule(rule: Rule | undefined, frame: RuleFrame): Decision {
  if (rule === undefined) return { hit: true, outcome: 'hit' }
  const cached = frame.decisions.get(rule)
  if (cached !== undefined) return cached
  let hit = rule.enabled !== false
  let outcome: Outcome = hit ? 'hit' : 'disabled'
  if (hit && typeof rule.when === 'function') {
    try {
      const decided = rule.when(frame.subject)
      hit = decided === true
      outcome = classifyOutcome(decided)
    } catch (error) {
      hit = false
      outcome = 'error'
      frame.warnOnce(`rule ${rule.id} condition failed: ${String((error as { message?: unknown } | null)?.message ?? error)}`)
    }
  }
  const decided = { hit, outcome, reminders: hit ? rule.when?.memoryReminders ?? [] : [] }
  frame.decisions.set(rule, decided)
  return decided
}

export function ruleMatches(rule: Rule | undefined, frame: RuleFrame) {
  if (rule === undefined) return true
  const cached = frame.decisions.get(rule)
  if (cached !== undefined) return cached.hit
  const decided = decideRule(rule, frame)
  report(frame, rule, decided.outcome)
  return decided.hit
}

export function actionMatches(entry: Entry, frame: RuleFrame) {
  if (frame.frozenActionMatches?.has(entry)) return frame.frozenActionMatches.get(entry)!
  if (!hostDependenciesAvailable(entry, frame, 'before', () => {
    frame.actionOutcomes.set(entry, 'unavailable')
    if (!frame.actionDecisions.has(entry)) { frame.actionDecisions.add(entry); report(frame, entry.rule, 'unavailable') }
  })) return false
  if (!frame.ignoreSubagentDependency && entry.rule?.subagentAvailable?.(entry, frame) === false) {
    frame.actionOutcomes.set(entry, 'unavailable')
    if (!frame.actionDecisions.has(entry)) { frame.actionDecisions.add(entry); report(frame, entry.rule, 'unavailable') }
    return false
  }
  if (!hostDependenciesAvailable(entry, frame, 'post-tool', () => {
    frame.actionOutcomes.set(entry, 'unavailable')
    if (!frame.actionDecisions.has(entry)) { frame.actionDecisions.add(entry); report(frame, entry.rule, 'unavailable') }
  })) return false
  const branched = entry.actionWhen !== undefined || entry.bypassRuleWhen === true || entry.takeAssembly !== undefined
  if (!branched) {
    const cached = entry.rule !== undefined && frame.decisions.has(entry.rule)
    const ruled = decideRule(entry.rule, frame)
    const blocked = ruled.hit && entry.rule?.resultTextAvailable?.(entry, frame) === false
    const hit = ruled.hit && !blocked
    const outcome = blocked ? 'unavailable' : ruled.outcome
    if (blocked) {
      if (!frame.actionDecisions.has(entry)) {
        frame.actionDecisions.add(entry)
        report(frame, entry.rule, outcome)
      }
    } else if (entry.rule !== undefined && !cached) report(frame, entry.rule, outcome)
    frame.actionOutcomes.set(entry, outcome)
    frame.reminders.set(entry, hit ? ruled.reminders ?? [] : [])
    return hit
  }
  const ruled: Decision = entry.bypassRuleWhen === true ? { hit: true, outcome: 'hit' } : decideRule(entry.rule, frame)
  let hit = ruled.hit
  let outcome = ruled.outcome
  if (hit) {
    try {
      const decided = entry.actionWhen === undefined ? true : entry.actionWhen(frame.subject)
      hit = decided === true
      outcome = classifyOutcome(decided)
    } catch (error) {
      hit = false
      outcome = 'error'
      frame.warnOnce(`action ${entry.id} condition failed: ${String((error as { message?: unknown } | null)?.message ?? error)}`)
    }
  }
  if (hit && entry.rule?.resultTextAvailable?.(entry, frame) === false) {
    hit = false
    outcome = 'unavailable'
  }
  if (hit && entry.takeAssembly?.(frame.args[1] as AssembleContext) === false) {
    hit = false
    outcome = 'miss'
  }
  if (!frame.actionDecisions.has(entry)) {
    frame.actionDecisions.add(entry)
    report(frame, entry.rule, outcome)
  }
  frame.reminders.set(entry, hit ? [...(ruled.reminders ?? []), ...(entry.actionWhen?.memoryReminders ?? [])] : [])
  frame.actionOutcomes.set(entry, outcome)
  return hit
}

export function actionMemoryReminder(entry: Entry, frame: RuleFrame) {
  return frame.reminders.get(entry)?.[0]
}

export function recheckMemoryReminder(entry: Entry, frame: RuleFrame, expected?: Reminder) {
  if (expected === undefined) return true
  const current = ruleFrame(frame.channel, frame.args, frame.warnOnce, undefined)
  if (!actionMatches(entry, current)) return false
  const fact = actionMemoryReminder(entry, current)
  return fact?.predicate === expected.predicate && fact.moduleId === expected.moduleId
    && fact.pendingVersion === expected.pendingVersion && fact.epoch === expected.epoch
}
