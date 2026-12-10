export interface PromotionTracker {
  status(agent?: unknown): { boundary: number; promoted: boolean }
  observe(session: unknown, event: unknown): void
}

export interface EpochPromotionOptions {
  includeSubagents?: boolean
  promoteGate?: boolean
  promoteAfterFirstResponse?: boolean
  promoteAfterFirstTool?: boolean
  maxPromoteSteps?: number
  reasoningPattern?: string
  reasoningNegativePattern?: string
  reasoningFlags?: string
}

export function createEpochPromotion(promoteEvents: Iterable<string>, options?: EpochPromotionOptions): PromotionTracker
export function isSuccessfulCompactionEnd(event: unknown): boolean
