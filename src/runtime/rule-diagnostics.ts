import type { PersonaIdentityOutcome, RuleDiagnosticRecord, RuleOutcomeKind } from '../shared/bridge-contract.ts'

export const RULE_DIAGNOSTIC_LIMIT = 512

export interface RuleOutcomeReport {
  moduleId?: string
  ruleId: string
  channel: string
  outcome: RuleOutcomeKind
  identityOutcome?: PersonaIdentityOutcome
  definitionRevision?: string
  actionId?: string
  agentId?: string
  reason?: string
}

export interface RuleDiagnosticsSnapshot {
  records: RuleDiagnosticRecord[]
  dropped: number
}

export const emptyRuleDiagnostics = (): RuleDiagnosticsSnapshot => ({ records: [], dropped: 0 })

export interface RuleDiagnosticsLedger {
  record(report: RuleOutcomeReport): void
  snapshot(): RuleDiagnosticsSnapshot
  invalidateIdentity(moduleIds: readonly string[]): void
}

const keyOf = (report: RuleOutcomeReport): string =>
  `${report.moduleId ?? ''}\u0000${report.ruleId}\u0000${report.channel}\u0000${report.actionId ?? ''}\u0000${report.agentId ?? ''}`

export function createRuleDiagnosticsLedger(): RuleDiagnosticsLedger {
  const counters = new Map<string, RuleDiagnosticRecord>()
  let dropped = 0
  return {
    invalidateIdentity(moduleIds) {
      for (const [key, record] of counters) if (record.identityOutcome !== undefined && moduleIds.includes(record.moduleId ?? '')) counters.delete(key)
    },
    record(report) {
      const outcome = report.outcome
      if (outcome === 'disabled') return
      const key = keyOf(report)
      let record = counters.get(key)
      if (record === undefined) {
        if (counters.size >= RULE_DIAGNOSTIC_LIMIT) {
          dropped += 1
          return
        }
        record = {
          ...(report.moduleId === undefined ? {} : { moduleId: report.moduleId }),
          ruleId: report.ruleId,
          channel: report.channel,
          hit: 0,
          miss: 0,
          unavailable: 0,
          error: 0,
        }
        counters.set(key, record)
      }
      if (report.identityOutcome === undefined) record[outcome] += 1
      else {
        record.identityOutcome = report.identityOutcome
        record.definitionRevision = report.definitionRevision
        if (report.actionId !== undefined) record.actionId = report.actionId
        if (report.agentId !== undefined) record.agentId = report.agentId
        if (report.reason === undefined) delete record.reason
        else record.reason = report.reason
      }
    },
    snapshot() {
      return { records: [...counters.values()].map(record => ({ ...record })), dropped }
    },
  }
}
