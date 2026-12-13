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
