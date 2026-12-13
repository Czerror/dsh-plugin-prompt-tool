import { scheduleActions, compareEntries } from '#rule-engine/execution/schedule'
import { createRuleBindings } from './runtime/rule-bindings.mjs'
import { sourceError } from './runtime/bind-rule.mjs'
import { dispatchEvent } from './runtime/dispatch-event.mjs'
import { confirmDelivered, runPreStepBatch } from './executor.mjs'
import { createPreStepSource, moduleSourceId } from './pre-step-source.mjs'
import { createLayerRuntime } from './layers.mjs'
import { actionAudiences, completeRuleSections, validateDeliverySources } from './rule-spec.mjs'
import { ruleFrame, actionMatches } from './conditions/evaluation.mjs'
import { createPromotionPool } from './promotion-pool.mjs'
import { PROMOTE_EVENTS, createWarnOnce, getService, isDelegated, matchesAudience } from './shared.mjs'
import { PERSONA_PREFIX, planPersonaActions, stripPersonaIdentity } from './actions/persona.mjs'
import { toolStepFor } from './tool-scope.mjs'
import { PRE_STEP_COORDINATOR_SERVICE } from './service-names.mjs'
import { scopeChainOf, scopeOf } from '@deepseek-ai/dsh-scope'
import { installToolStepAssembly } from './tool-step-assembly.mjs'
import { subagentParamsStatus } from './subagent-params.mjs'
import { createHostControlAgent } from './host-control-agent.mjs'
import { applyToolDescriptions } from './actions/assembly.mjs'
import { createSectionPresentation } from './sections.mjs'
import { applyTransportDescriptions, toolDescriptionObservation, settleSkillDescriptions, skillDescriptionObservation } from './tool-metadata.mjs'

export function createRuleRuntime(ctx, options = {}) {
  const warnOnce = options.warnOnce ?? createWarnOnce(ctx, options.plugin ?? 'rule-engine')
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
  let records = new Map()
  let schedule = scheduleActions([], [])
  const sectionPresentation = createSectionPresentation(ctx, () => layers?.sectionNames() ?? [])
  const listeners = new Map()
  const ruleOwners = new WeakMap()
  const resultTextOwner = {}
  const memo = new Map()
  const report = options.onOutcome === undefined ? undefined : (rule, channel, outcome) => options.onOutcome({ moduleId: ruleOwners.get(rule), ruleId: rule.id, channel, outcome })
  const assemblyFrames = new WeakMap()
  const assemblyPersonaPlans = new WeakMap()
  const assemblyFrame = (context, assembly = {}) => {
    let frame = assemblyFrames.get(context)
    if (frame === undefined) {
      frame = ruleFrame('system-prompt/assemble', [assembly, context], warnOnce, ctx, report)
      assemblyFrames.set(context, frame)
    }
    return frame
  }
  let layers
  const hostControls = createHostControlAgent(() => records.values(), options.onOutcome, options.agent, ctx,
    (channel, args) => ruleFrame(channel, args, warnOnce, ctx, report))
  let releaseAssembly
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
  const bindings = createRuleBindings(ctx, {
    ...options, plugin: options.plugin ?? 'rule-engine', warnOnce, promotionPool: pool,
    hostControls, owners: ruleOwners,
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
        catch (error) { throw sourceError(error, moduleId) }
      }
      standalone.set(sourceId, source)
      return () => {
        if (standalone.get(sourceId) !== source) return
        standalone.delete(sourceId)
        registrations.get(sourceId)?.()
        registrations.delete(sourceId)
      }
    },
  })

  const publishPoints = () => {
    let rebindSections = false
    for (const [key, { point }] of schedule.points) {
      if (listeners.has(key)) continue
      const prepend = point.waterfallPosition === 'outermost'
      if (point.channel === 'system-prompt/assemble' && prepend) rebindSections = true
      listeners.set(key, ctx.on(point.channel,
        dispatchEvent(ctx, point, () => schedule.points.get(key)?.handlers ?? [], warnOnce, report, () => active,
          (context, assembly) => options.externalAssembly === true || releaseAssembly !== undefined
            ? assemblyFrame(context, assembly) : ruleFrame('system-prompt/assemble', [assembly, context], warnOnce, ctx, report)),
        prepend ? { prepend: true } : undefined))
    }
    for (const [key, off] of listeners) {
      if (schedule.points.has(key)) continue
      off()
      listeners.delete(key)
    }
    if (rebindSections) sectionPresentation.bind()
  }

  let persona
  const releasePersona = current => {
    if (current === undefined) return
    for (const off of current.releases.splice(0).reverse()) off()
    for (const restore of current.restores.splice(0).reverse()) restore()
  }
  const installPersona = plan => {
    const current = { plan, releases: [], restores: [] }
    try {
      const prompt = getService(ctx, 'systemPrompt')
      for (const section of plan.sections) {
        const restore = options.persona?.suspend?.(section.name)
        if (restore !== undefined) current.restores.push(restore)
        current.releases.push(prompt.section(section))
      }
      if (plan.suppressRuntimeContext) current.releases.push(prompt.suppressRuntimeContext())
      return current
    } catch (error) {
      try { releasePersona(current) } catch (cleanupError) {
        throw Object.assign(new AggregateError([error, cleanupError], `persona registration and cleanup failed: ${String(error.message)}; ${String(cleanupError.message)}`), { recoveryFailed: true })
      }
      throw error
    }
  }
  const commitPersona = plan => {
    const old = persona?.plan
    if (old?.customPrefix === plan.customPrefix && old?.identityEntries?.length === plan.identityEntries?.length
      && old?.identityEntries?.every((entry, index) => entry === plan.identityEntries[index])
      && old?.suppressRuntimeContext === plan.suppressRuntimeContext && old.sections.length === plan.sections.length
      && old.sections.every((section, index) => ['name', 'text', 'order', 'complete', 'interpolate'].every(key => section[key] === plan.sections[index][key]))) return
    releasePersona(persona)
    persona = undefined
    try { persona = installPersona(plan) }
    catch (error) {
      if (old !== undefined) {
        try { persona = installPersona(old) }
        catch (restoreError) {
          throw Object.assign(new AggregateError([error, restoreError], `persona replacement and recovery failed: ${String(error.message)}; ${String(restoreError.message)}`), { recoveryFailed: true })
        }
      }
      throw error
    }
  }
  const preparePersona = (context = {}, preview = false) => {
    const entries = schedule.personas
    if (entries.length === 0 && persona === undefined && options.persona === undefined) return undefined
    context = context.agent === undefined ? { agent: options.agent, ...context } : context
    context.signal?.throwIfAborted()
    if (entries.length > 0 && context.agent === undefined) throw new TypeError('persona rules require the real Agent')
    const audience = isDelegated(context.agent?.session) ? 'subagent' : 'main'
    const frame = assemblyFrame(context)
    const selected = entries.filter(entry => {
      if (!matchesAudience(entry.action.audience, audience)) { frame.actionOutcomes.set(entry, 'miss'); return false }
      return actionMatches(entry, frame)
    })
    if (!preview) for (const entry of entries) {
      if (entry.action.stripDefaultIdentity === undefined || selected.includes(entry)) continue
      const outcome = frame.decisions.get(entry.rule)?.outcome ?? 'miss'
      try { options.onOutcome?.({ moduleId: entry.sourceModuleId, ruleId: entry.rule.id, channel: `persona:identity:${entry.action.stripDefaultIdentity}`, outcome,
        identityOutcome: outcome === 'error' ? 'error' : outcome === 'unavailable' ? 'condition-unavailable' : 'condition-miss',
        definitionRevision: entry.rule.definitionRevision, actionId: entry.id, agentId: context.agent?.id }) } catch {}
    }
    if ([...frame.decisions.values()].some(decision => decision.outcome === 'error')) throw new Error('persona condition evaluation failed; keeping previous contribution')
    const prompt = getService(ctx, 'systemPrompt')
    const plan = planPersonaActions(selected, context, prompt, options.persona, options.variableStore, warnOnce, preview)
    if (!preview) plan.instructionsObservations = entries.filter(entry => entry.action.retiredFields?.includes('instructionsMaxBytes')).map(entry => {
      const outcome = frame.actionOutcomes.get(entry) ?? 'miss'
      return { moduleId: entry.sourceModuleId, ruleId: entry.rule.id, channel: 'persona:instructions',
        outcome: outcome === 'hit' ? 'unavailable' : outcome,
        identityOutcome: outcome === 'hit' ? 'condition-unavailable' : outcome === 'error' ? 'error' : 'condition-miss',
        definitionRevision: entry.rule.definitionRevision, actionId: entry.id, agentId: context.agent?.id,
        ...(outcome === 'hit' ? { reason: 'persona.instructionsMaxBytes requires the retired early loader; the official instruction limit remains in effect' } : {}) }
    })
    const rules = [...records.values()].flatMap(record => record.source.rules)
    const complete = completeRuleSections(rules, audience)
    const prefix = plan.sections.find(section => section.name === PERSONA_PREFIX) ?? options.persona?.inherited?.(PERSONA_PREFIX)
    if (prefix?.complete === true && complete.length > 0) throw new TypeError(`persona and rules have multiple complete sections for ${audience}`)
    if (prefix?.complete === true || complete.length > 0) {
      const append = rules.some(rule => rule.enabled !== false && rule.actions.some(action => action.kind === 'assembly'
        && action.target?.sections?.append?.length > 0 && actionAudiences(rule, action.id).has(audience)))
      if (append) throw new TypeError(`persona/rules complete conflicts with sections.append for ${audience}`)
    }
    context.signal?.throwIfAborted()
    return plan
  }
  const prepareSubagentParams = (context = {}, preview = false) => {
    context = context.agent === undefined ? { agent: options.agent, ...context } : context
    const frame = assemblyFrame(context)
    frame.ignoreSubagentDependency = preview
    const entries = schedule.subagentParams
    const selected = entries.filter(entry => actionMatches(entry, frame))
    frame.ignoreSubagentDependency = false
    const plan = []
    const conflicts = new Set()
    for (const entry of selected) {
      const action = entry.action
      const previous = plan.find(value => value.tool === action.tool && value.provider === action.provider)
      if (previous !== undefined && previous.maxDepth !== action.maxDepth) conflicts.add(`${action.tool}/${action.provider}`)
      if (previous === undefined) plan.push(Object.freeze({ tool: action.tool, provider: action.provider, maxDepth: action.maxDepth,
        contextOrder: getService(ctx, 'systemPrompt')?.getContextOrder?.('SUBAGENT_DELEGATION') ?? 0 }))
    }
    if (preview && conflicts.size > 0) throw new TypeError(`subagent-params maxDepth conflict for ${[...conflicts].join(', ')}`)
    frame.subagentConflicts = conflicts
    return { values: Object.freeze(plan.filter(entry => !conflicts.has(`${entry.tool}/${entry.provider}`))), observations: preview ? [] : entries.map(entry => {
      const conflict = conflicts.has(`${entry.action.tool}/${entry.action.provider}`)
      const outcome = conflict ? 'unavailable' : frame.actionOutcomes.get(entry) ?? 'miss'
      const status = subagentParamsStatus(ctx, entry.action, context)
      return { moduleId: entry.sourceModuleId, ruleId: entry.rule.id, channel: 'subagent:params', outcome,
        identityOutcome: outcome === 'hit' ? 'matched' : outcome === 'error' ? 'error' : outcome === 'unavailable' ? 'condition-unavailable' : 'condition-miss',
        definitionRevision: entry.rule.definitionRevision, actionId: entry.id, agentId: context.agent?.id,
        ...(outcome === 'unavailable' ? { reason: conflict ? `委派深度 maxDepth conflict: ${entry.action.tool}/${entry.action.provider}` : status.reason } : {}) }
    }) }
  }
  const needsAssembly = () => runtime.needsProgramRoot() || schedule.replacesContexts || schedule.personas.length > 0

  const activate = sources => {
    records = bindings.synchronize(sources)
    hostControls.reset()
    const text = [...records.values()].flatMap(record => record.text)
    if (text.length > 0) layers ??= createLayerRuntime(ctx, warnOnce, { agent: options.agent, turnStopBudgets: new Map(), sourceError })
    layers?.replace(text)
    schedule = scheduleActions(records.values(), layers?.entries() ?? [])
    const preflight = () => ruleFrame('system-prompt/assemble', [{}, { agent: options.agent }], warnOnce, ctx)
    hostControls.preflight(preflight, 'before')
    prepareSubagentParams({}, true)
    hostControls.preflight(preflight, 'after')
    const personaPlan = preparePersona({}, true)
    publishPoints()
    if (options.externalAssembly !== true && releaseAssembly === undefined && needsAssembly()) {
      const scope = scopeOf(ctx)
      releaseAssembly = installToolStepAssembly(ctx, {
        knows: agent => active && needsAssembly()
          && (options.agent === undefined ? scope === undefined || scopeChainOf(agent).includes(scope) : agent === options.agent),
        ensureFresh: async () => {},
        assemble: (context, invoke) => { runtime.prepareAssembly(context); return invoke() },
        prepareToolSurface: context => runtime.prepareToolSurface(context),
        settlePresentation: (assembly, context) => runtime.settlePresentation(assembly, context),
        settle: (assembly, context) => runtime.settleToolSurface(assembly, context),
      })
    }
    if (personaPlan !== undefined) commitPersona(personaPlan)
    bindings.commit()
  }

  let accepted = []
  const runtime = {
    replace(sources) {
      if (!active) throw new Error('rule runtime disposed')
      if (sources.length === accepted.length && sources.every((source, i) =>
        source.moduleId === accepted[i].moduleId && source.rules === accepted[i].rules)) return
      validateDeliverySources(sources)
      try {
        activate(sources)
        accepted = sources.map(({ moduleId, rules }) => ({ moduleId, rules }))
      } catch (error) {
        try { activate(accepted) }
        catch (restoreError) {
          throw Object.assign(new AggregateError([error, restoreError],
            `rule source replacement and recovery failed: ${error.message}; ${restoreError.message}`),
          { sourceModuleId: error.sourceModuleId, recoveryFailed: true })
        }
        throw error
      }
    },
    prepareAssembly(context) {
      if (!active) return
      if (context !== undefined) assemblyFrames.delete(context)
      const step = toolStepFor(context)
      hostControls.prepare(() => assemblyFrame(context ?? { agent: options.agent }), step, context)
      const delegation = prepareSubagentParams(context)
      if (step != null) { step.subagentParams = delegation.values; step.subagentObservations = delegation.observations }
      if (step != null) {
        const entries = schedule.resultEdits
        const frames = new WeakMap()
        const plans = entries.map(entry => Object.freeze({
          ...entry.handler.resultTextPlan, owner: resultTextOwner, entry,
          edits: Object.freeze(entry.handler.resultTextPlan.edits.map(value => Object.freeze({ ...value }))),
          matches(exec, result) {
            let frame = frames.get(exec)
            if (frame === undefined) {
              frame = ruleFrame('tools/post-execute', [exec, result], warnOnce, ctx, report)
              frame.subject.model = step.modelSelection?.model
              frames.set(exec, frame)
            }
            return actionMatches(entry, frame)
          },
        }))
        step.resultTextPlans = Object.freeze([...(step.resultTextPlans ?? []).filter(plan => plan.owner !== resultTextOwner), ...plans]
          .sort((a, b) => compareEntries(a.entry, b.entry)))
      }
      const descriptions = schedule.descriptions
      if (descriptions.length > 0) {
        const frame = assemblyFrame(context)
        if (step != null) step.toolDescriptionSource ??= step.toolSet.view(context.agent)
        for (const entry of descriptions) for (const field of ['toolDescriptions', 'skillDescriptions']) {
          if (!entry.action.target[field]?.length) continue
          const hit = actionMatches(entry, frame)
          const accepted = frame.frozenActionMatches ??= new Map()
          accepted.set(entry, hit)
          const outcome = frame.actionOutcomes.get(entry) ?? 'miss'
          const ruled = frame.decisions.get(entry.rule)
          const condition = ruled?.outcome === 'unavailable' ? entry.rule.conditionTrees?.when
            : entry.bypassRuleWhen || ruled?.hit ? entry.action.conditions : undefined
          const missingTool = outcome === 'unavailable' && step != null && condition?.tool !== undefined
            && !step.toolDescriptionSource.has(condition.tool.name) ? condition.tool.name : undefined
          const conditionReason = missingTool === undefined ? undefined
            : `tool condition ${JSON.stringify(missingTool)} target missing from resolved tool step; skipped`
          const reasons = []
          const plan = { entries: Object.freeze(hit ? entry.action.target[field].map(value => Object.freeze({ ...value })) : []),
            plugin: `module:${entry.sourceModuleId}/rule:${entry.rule.id}`, warnOnce, owner: ctx }
          if (hit) {
            if (step == null) reasons.push(`assembly.${field} requires a resolved tool step; skipped`)
            else if (field === 'toolDescriptions') applyToolDescriptions(step.toolDescriptionSource, [...(step.toolDescriptions ?? []), plan].map(source => ({ ...source, entries: source.entries.filter(value => value.name !== 'run_code'), source })), (value, reason) => { if (value.source === plan) reasons.push(reason) })
          }
          plan.observation = Object.freeze({ moduleId: entry.sourceModuleId, ruleId: entry.rule.id, channel: field === 'toolDescriptions' ? 'tool:descriptions' : 'skill:descriptions',
            actionId: entry.id, agentId: context.agent?.id, definitionRevision: entry.rule.definitionRevision,
            outcome: reasons.length > 0 ? 'unavailable' : outcome,
            identityOutcome: reasons.length > 0 ? 'target-mismatch' : hit ? 'matched' : outcome === 'error' ? 'error' : outcome === 'unavailable' ? 'condition-unavailable' : 'condition-miss',
            ...(reasons.length > 0 ? { reason: reasons.join('; ') } : conditionReason === undefined ? {} : { reason: conditionReason }) })
          if (step == null) { try { options.onOutcome?.(plan.observation) } catch {} }
          else {
            const plans = step[field] ??= []
            plans.push(Object.freeze(plan))
          }
        }
      }
      const plan = preparePersona(context)
      if (plan !== undefined) {
        commitPersona(plan)
        if (context !== undefined) assemblyPersonaPlans.set(context, plan)
      }
    },
    needsProgramRoot() {
      return schedule.toolSurfaces.length > 0 || schedule.descriptions.length > 0 || schedule.resultEdits.length > 0
        || [...records.values()].some(record => record.subagentParams.length > 0 || hostControls.has(record))
    },
    prepareToolSurface(context) {
      const handlers = schedule.toolSurfaces
      if (handlers.length === 0) return
      const frame = assemblyFrame(context)
      const step = toolStepFor(context)
      const candidates = step === undefined ? undefined : new Set(step.originalToolSet.view(context.agent).keys())
      for (const entry of handlers) {
        if (!active) break
        if (!actionMatches(entry, frame)) { entry.miss?.(frame); continue }
        entry.handler.prepareToolSurface(context, candidates)
      }
    },
    async settlePresentation(assembly, context) {
      const frame = assemblyFrame(context, assembly)
      let result = assembly
      const handlers = schedule.toolSurfaces
      for (const entry of handlers) {
        if (!active) break
        if (!actionMatches(entry, frame)) { entry.miss?.(frame); continue }
        result = await entry.handler(result, context, () => result, frame)
      }
      return stripPersonaIdentity(result, assemblyPersonaPlans.get(context), options.onOutcome, context.agent?.id)
    },
    async settleToolSurface(assembly, context) {
      const result = applyTransportDescriptions(assembly, toolStepFor(context))
      await settleSkillDescriptions(ctx, context)
      for (const observation of assemblyPersonaPlans.get(context)?.instructionsObservations ?? []) {
        try { options.onOutcome?.(observation) } catch {}
      }
      for (const observation of toolStepFor(context)?.subagentObservations ?? []) {
        try { options.onOutcome?.(observation) } catch {}
      }
      hostControls.observe(toolStepFor(context))
      for (const plan of toolStepFor(context)?.toolDescriptions ?? []) if (plan.owner === ctx) {
        try { options.onOutcome?.(toolDescriptionObservation(plan, toolStepFor(context))) } catch {}
      }
      for (const plan of toolStepFor(context)?.skillDescriptions ?? []) if (plan.owner === ctx) {
        try { options.onOutcome?.(skillDescriptionObservation(plan, toolStepFor(context))) } catch {}
      }
      return result
    },
    dispose() {
      if (!active) return
      active = false
      sectionPresentation.dispose()
      releaseAssembly?.()
      releasePersona(persona)
      persona = undefined
      bindings.dispose()
      records.clear()
      layers?.dispose()
      for (const release of listeners.values()) release()
      listeners.clear()
      schedule = scheduleActions([], [])
      accepted = []
      releaseFallback?.()
      releaseMemo?.()
      hostControls.dispose()
      if (ownsPool) pool.dispose()
    },
  }
  sectionPresentation.bind()
  return runtime
}

export function mountRuleSources(ctx, sources, options = {}) {
  validateDeliverySources(sources)
  const runtime = createRuleRuntime(ctx, options)
  try { runtime.replace(sources) } catch (error) { runtime.dispose(); throw error }
  return () => runtime.dispose()
}
