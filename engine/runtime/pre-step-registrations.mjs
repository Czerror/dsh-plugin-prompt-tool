import { confirmDelivered, runPreStepBatch } from '../executor.mjs'
import { createPreStepSource, moduleSourceId } from '../pre-step-source.mjs'
import { createPromotionPool } from '../promotion-pool.mjs'
import { PROMOTE_EVENTS, getService } from '../shared.mjs'
import { PRE_STEP_COORDINATOR_SERVICE } from '../service-names.mjs'
import { sourceError } from './bind-rule.mjs'

export function preStepRegistrations(ctx, options, warnOnce) {
  const coordinatorOf = () => {
    const value = getService(ctx, PRE_STEP_COORDINATOR_SERVICE)
    return typeof value?.registerPreset === 'function' ? value : undefined
  }
  const initialCoordinator = coordinatorOf()
  const pool = options.promotionPool ?? initialCoordinator?.promotionPool ?? createPromotionPool(ctx)
  const ownsPool = options.promotionPool === undefined && initialCoordinator?.promotionPool === undefined
  const promotion = options.promotion ?? initialCoordinator?.promotion ?? {
    main: pool.tracker(PROMOTE_EVENTS.either, { includeSubagents: false }),
    withSubagents: pool.tracker(PROMOTE_EVENTS.either, { includeSubagents: true }),
  }
  const standalone = new Map()
  const registrations = new Map()
  let registeredCoordinator = initialCoordinator
  let active = true
  const memo = new Map()
  let releaseMemo, releaseFallback
  const register = (coordinator, source) => {
    if (coordinator.promotion === undefined) throw new TypeError('prompt-tool: pre-step coordinator v2 must expose a promotion owner')
    return coordinator.registerPreset(source.sourceId, { ...source, promotion: coordinator.promotion }) ?? (() => {})
  }
  const ensureFallback = () => {
    if (releaseFallback !== undefined) return
    releaseMemo = ctx.on('session/event', (session, event) => confirmDelivered(memo, session, event))
    try {
      releaseFallback = ctx.on('agent/pre-step', async (payload, next) => {
        const coordinator = coordinatorOf()
        if (coordinator !== registeredCoordinator) {
          for (const release of registrations.values()) release()
          registrations.clear()
          registeredCoordinator = coordinator
          if (coordinator !== undefined) for (const source of standalone.values()) registrations.set(source.sourceId, register(coordinator, source))
        }
        const sources = [...standalone.values()]
        const decision = await next()
        if (!active || coordinator !== undefined || sources.length === 0) return decision
        return runPreStepBatch({ sources, ctx, payload, agent: payload?.agent, decision, memo, warnOnce })
      }, { prepend: true })
    } catch (error) { releaseMemo(); releaseMemo = undefined; throw error }
  }
  const releaseUnused = () => {
    if (standalone.size > 0) return
    releaseMemo?.()
    releaseFallback?.()
    releaseMemo = releaseFallback = undefined
    memo.clear()
  }

  return {
    pool,
    registerPreStep(moduleId, configs, ruleActions) {
      ensureFallback()
      const sourceId = moduleSourceId(moduleId)
      const source = createPreStepSource({
        sourceId, ctx, configs, ruleActions, promotion,
        onOutcome: options.onOutcome && (event => options.onOutcome({ moduleId, ...event })),
      })
      const coordinator = coordinatorOf()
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
