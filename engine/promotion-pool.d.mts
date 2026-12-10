import type { PromotionTracker } from './compaction-epoch.mjs'

export interface PromotionPool {
  tracker(promoteEvents: readonly string[], options?: Record<string, unknown>): PromotionTracker
  dispose(): void
}

export function createPromotionPool(ctx: unknown): PromotionPool
