import type { Context } from '@deepseek-ai/cordis'
import type { MountRuleSourcesOptions } from '../rule-runtime.ts'
import type { PreStepAction, PreStepConfigLike, PreStepPromotion, PreStepSource } from '../pre-step-source.ts'
import type { PromotionPool } from '../promotion-pool.ts'
import type { WarnOnce } from '../shared.ts'
import { confirmDelivered, runPreStepBatch } from '../executor.ts'
import { createPreStepSource, moduleSourceId } from '../pre-step-source.ts'
import { createPromotionPool } from '../promotion-pool.ts'
import { PROMOTE_EVENTS, getService } from '../shared.ts'
import { PRE_STEP_COORDINATOR_SERVICE } from '../service-names.ts'
import { sourceError } from './bind-rule.ts'

interface Coordinator {
  promotionPool?: PromotionPool
  promotion: PreStepPromotion
  registerPreset(sourceId: string, source: PreStepSource): () => void
}

export function preStepRegistrations(ctx: Context, options: MountRuleSourcesOptions, warnOnce: WarnOnce) {
  const coordinatorOf = () => {
    const value = getService<Coordinator>(ctx, PRE_STEP_COORDINATOR_SERVICE)
    return typeof value?.registerPreset === 'function' ? value : undefined
  }
  const initialCoordinator = coordinatorOf()
  const pool = options.promotionPool ?? initialCoordinator?.promotionPool ?? createPromotionPool(ctx)
  const ownsPool = options.promotionPool === undefined && initialCoordinator?.promotionPool === undefined
  const promotion = options.promotion ?? initialCoordinator?.promotion ?? {
    main: pool.tracker(PROMOTE_EVENTS.either, { includeSubagents: false }),
    withSubagents: pool.tracker(PROMOTE_EVENTS.either, { includeSubagents: true }),
  }
  const standalone = new Map<string, PreStepSource>()
  const registrations = new Map<string, () => void>()
  let registeredCoordinator = initialCoordinator
  let active = true
  const memo = new Map<string, Set<string>>()
  let releaseMemo: (() => void) | undefined, releaseFallback: (() => void) | undefined
  let stopWatching: (() => void) | undefined
  const register = (coordinator: Coordinator, source: PreStepSource) => {
    if (coordinator.promotion === undefined) throw new TypeError('prompt-tool: pre-step coordinator v2 must expose a promotion owner')
    return coordinator.registerPreset(source.sourceId, { ...source, promotion: coordinator.promotion }) ?? (() => {})
  }
  const stopFallback = () => {
    releaseMemo?.()
    releaseFallback?.()
    releaseMemo = releaseFallback = undefined
    memo.clear()
  }
  const ensureFallback = () => {
    releaseFallback ??= ctx.on('agent/pre-step', async (payload, next) => {
      if (!standalone.size) return next()
      releaseMemo ??= ctx.on('session/event', (session, event) => confirmDelivered(memo, session, event))
      const sources = [...standalone.values()]
      const decision = await next()
      if (!active) return decision
      return runPreStepBatch({ sources, ctx, payload, agent: payload?.agent, decision, memo, warnOnce })
    }, { prepend: true })
  }
  const syncCoordinator = () => {
    const coordinator = coordinatorOf()
    if (coordinator !== registeredCoordinator) {
      for (const release of registrations.values()) release()
      registrations.clear()
      if (coordinator) {
        stopFallback()
        for (const source of standalone.values()) registrations.set(source.sourceId, register(coordinator, source))
      }
      registeredCoordinator = coordinator
    }
    if (!coordinator) ensureFallback()
    return coordinator
  }
  const releaseUnused = () => {
    if (standalone.size > 0) return
    stopWatching?.()
    stopWatching = undefined
    stopFallback()
  }

  return {
    pool,
    registerPreStep(moduleId: string, configs: PreStepConfigLike[], ruleActions: PreStepAction[]) {
      const sourceId = moduleSourceId(moduleId)
      const source = createPreStepSource({
        sourceId, ctx, configs, ruleActions, promotion,
        onOutcome: options.onOutcome && (event => options.onOutcome!({ moduleId, ...event })),
      })
      stopWatching ??= ctx.on('internal/service', name => {
        if (name === PRE_STEP_COORDINATOR_SERVICE) syncCoordinator()
      })
      const coordinator = syncCoordinator()
      if (coordinator !== undefined) {
        try { registrations.set(sourceId, register(coordinator, source)) }
        catch (error) { releaseUnused(); throw sourceError(error, moduleId) }
      }
      standalone.set(sourceId, source)
      return () => {
        if (standalone.get(sourceId) !== source) return
        standalone.delete(sourceId)
        registrations.get(sourceId)?.()
        registrations.delete(sourceId)
      }
    },
    releaseUnused,
    dispose() {
      active = false
      for (const release of registrations.values()) release()
      registrations.clear()
      standalone.clear()
      releaseUnused()
      if (ownsPool) pool.dispose()
    },
  }
}
