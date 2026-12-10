import { subjectOf } from './subject.mjs'
import { UNAVAILABLE } from './availability.mjs'
import { hostDependenciesAvailable } from './host-dependencies.mjs'

export function ruleFrame(channel, args, warnOnce = () => {}, ctx, onOutcome) {
  return { channel, args, subject: subjectOf(channel, args, warnOnce, ctx), decisions: new Map(), actionDecisions: new Set(), actionOutcomes: new Map(), reminders: new Map(), warnOnce, onOutcome }
}

function classifyOutcome(decided) {
  return decided === true ? 'hit' : decided === UNAVAILABLE ? 'unavailable' : 'miss'
}

function report(frame, rule, outcome) {
  try { frame.onOutcome?.(rule, frame.channel, outcome) } catch {}
}

function decideRule(rule, frame) {
  if (rule === undefined) return { hit: true, outcome: 'hit' }
  const cached = frame.decisions.get(rule)
  if (cached !== undefined) return cached
  let hit = rule.enabled !== false
  let outcome = hit ? 'hit' : 'disabled'
  if (hit && typeof rule.when === 'function') {
    try {
      const decided = rule.when(frame.subject)
      hit = decided === true
      outcome = classifyOutcome(decided)
    } catch (error) {
      hit = false
      outcome = 'error'
      frame.warnOnce(`rule ${rule.id} condition failed: ${String(error?.message ?? error)}`)
    }
  }
  const decided = { hit, outcome, reminders: hit ? rule.when?.soulReminders ?? [] : [] }
  frame.decisions.set(rule, decided)
  return decided
}

export function ruleMatches(rule, frame) {
  if (rule === undefined) return true
  const cached = frame.decisions.get(rule)
  if (cached !== undefined) return cached.hit
  const decided = decideRule(rule, frame)
  report(frame, rule, decided.outcome)
  return decided.hit
}

export function actionMatches(entry, frame) {
  if (frame.frozenActionMatches?.has(entry)) return frame.frozenActionMatches.get(entry)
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
  const branched = entry.actionWhen !== undefined || entry.bypassRuleWhen === true
  if (!branched) {
    const cached = frame.decisions.has(entry.rule)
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
  const ruled = entry.bypassRuleWhen === true ? { hit: true, outcome: 'hit' } : decideRule(entry.rule, frame)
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
      frame.warnOnce(`action ${entry.id} condition failed: ${String(error?.message ?? error)}`)
    }
  }
  if (hit && entry.rule?.resultTextAvailable?.(entry, frame) === false) {
    hit = false
    outcome = 'unavailable'
  }
  if (!frame.actionDecisions.has(entry)) {
    frame.actionDecisions.add(entry)
    report(frame, entry.rule, outcome)
  }
  frame.reminders.set(entry, hit ? [...(ruled.reminders ?? []), ...(entry.actionWhen?.soulReminders ?? [])] : [])
  frame.actionOutcomes.set(entry, outcome)
  return hit
}

export function actionSoulReminder(entry, frame) {
  return frame.reminders.get(entry)?.[0]
}

export function recheckSoulReminder(entry, frame, expected) {
  if (expected === undefined) return true
  const current = ruleFrame(frame.channel, frame.args, frame.warnOnce, undefined)
  if (!actionMatches(entry, current)) return false
  const fact = actionSoulReminder(entry, current)
  return fact?.predicate === expected.predicate && fact.moduleId === expected.moduleId
    && fact.pendingVersion === expected.pendingVersion && fact.epoch === expected.epoch
}
