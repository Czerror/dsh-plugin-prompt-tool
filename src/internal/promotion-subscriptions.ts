import type { PromotionPool } from '../engine/promotion-pool.ts'

type Subscribe = (releases: Array<() => void>) => PromotionPool

export const promotionSubscriptions = new WeakMap<PromotionPool, Subscribe>()
