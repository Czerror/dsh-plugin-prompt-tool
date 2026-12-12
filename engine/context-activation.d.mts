export const DIAGNOSTIC_LIMIT: number
export function clearContextActivationDiagnostics(session: unknown): void
export interface PreStepDiagnostics {
  turn?: number
  step?: number
  records: Array<{
    moduleId: string
    ruleId: string
    actionId: string
    result: 'included' | 'removed' | 'rejected' | 'no-user' | 'session-duplicate' | 'batch-duplicate' | 'empty' | 'skipped' | 'error'
  }>
  truncated: boolean
}
export interface ContextActivationDiagnosticsSnapshot {
  preStep?: PreStepDiagnostics
  records: Array<{ id: string; stage: string; reason: string; [key: string]: unknown }>
  truncated: boolean
  step: number
  /** false = 该会话尚未求值；true = 已求值（records 为空表示本次没有参与/入选条目）。 */
  evaluated: boolean
}
export function lastContextActivationDiagnostics(session: unknown): ContextActivationDiagnosticsSnapshot
export function selectContextActivation(...args: unknown[]): Set<Record<string, unknown>> & { diagnostics?: { records: unknown[]; truncated: boolean } }
export function conversationMessages(session: unknown, pending?: unknown[]): Array<{ id: unknown; role: string; text: string }>
