import type { Context } from '@deepseek-ai/cordis'
import type { EpochPromotionOptions, PromotionTracker } from './compaction-epoch.ts'
import { createEpochPromotion } from './compaction-epoch.ts'
import { promotionSubscriptions } from '../internal/promotion-subscriptions.ts'

export interface PromotionPool {
  tracker(promoteEvents: readonly string[], options?: EpochPromotionOptions): PromotionTracker
  dispose(): void
}

const KEYED_OPTIONS = [
  'includeSubagents',
  'promoteGate',
  'promoteAfterFirstResponse',
  'promoteAfterFirstTool',
  'reasoningPattern',
  'reasoningNegativePattern',
  'reasoningFlags',
  'maxPromoteSteps',
] as const

const trackKey = (promoteEvents: readonly string[], options: EpochPromotionOptions) => JSON.stringify([
  [...promoteEvents].sort(),
  KEYED_OPTIONS.map(key => [key, options[key]]),
])

/**
 * @param {object} ctx
 * @returns {{ tracker: (promoteEvents: readonly string[], options?: object) => object, dispose: () => void }}
 */
export function createPromotionPool(ctx: Context): PromotionPool {
  const trackers = new Map<string, { tracker: PromotionTracker; subscribers: number; permanent: boolean }>()
  let disposed = false
  const release = ctx.on('session/event', (session, event) => {
    for (const { tracker } of trackers.values()) tracker.observe(session, event)
  })
  const acquire = (events: readonly string[], options: EpochPromotionOptions = {}, releases?: Array<() => void>) => {
    const key = trackKey(events, options)
    let entry = trackers.get(key)
    if (!entry) {
      entry = { tracker: createEpochPromotion(events, options), subscribers: 0, permanent: false }
      trackers.set(key, entry)
    }
    if (!releases) entry.permanent = true
    else {
      entry.subscribers++
      releases.push(() => {
        if (--entry.subscribers === 0 && !entry.permanent) trackers.delete(key)
      })
    }
    return entry.tracker
  }
  const pool: PromotionPool = {
    tracker: (events, options) => acquire(events, options),
    dispose() {
      if (disposed) return
      disposed = true
      promotionSubscriptions.delete(pool)
      trackers.clear()
      release?.()
    },
  }
  promotionSubscriptions.set(pool, releases => ({
    tracker: (events, options) => acquire(events, options, releases),
    dispose() {},
  }))
  return pool
}
