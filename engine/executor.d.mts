import type { PreStepSource } from './pre-step-source.mjs'
import type { WarnOnce } from './shared.mjs'

export interface PreStepBatchOptions<T> {
  sources: ReadonlyArray<PreStepSource>
  ctx?: unknown
  agent?: unknown
  payload?: unknown
  decision: T
  memo?: Map<string, Set<string>>
  warnOnce?: WarnOnce
  ruleFrame?: unknown
}

export function runPreStepBatch<T>(options: PreStepBatchOptions<T>): Promise<T>

export function confirmDelivered(
  memo: Map<string, Set<string>> | null | undefined,
  session: unknown,
  event: unknown,
): void
