import type { Context } from '@deepseek-ai/cordis'
import type { EpochPromotionOptions, PromotionTracker } from './compaction-epoch.ts'
import { createEpochPromotion } from './compaction-epoch.ts'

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
  const trackers = new Map<string, PromotionTracker>()
  let disposed = false
  const release = ctx.on('session/event', (session, event) => {
    for (const tracker of trackers.values()) tracker.observe(session, event)
  })
  return {
    tracker(promoteEvents, options = {}) {
      const key = trackKey(promoteEvents, options)
      let tracker = trackers.get(key)
      if (tracker === undefined) {
        tracker = createEpochPromotion(promoteEvents, options)
        trackers.set(key, tracker)
      }
      return tracker
    },
    dispose() {
      if (disposed) return
      disposed = true
      trackers.clear()
      release?.()
    },
  }
}
