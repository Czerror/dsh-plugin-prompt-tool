import { scheduleActions } from '#rule-engine/execution/schedule'
import { createRuleBindings } from './runtime/rule-bindings.mjs'
import { sourceError } from './runtime/bind-rule.mjs'
import { dispatchEvent } from './runtime/dispatch-event.mjs'
import { createLayerRuntime } from './layers.mjs'
import { preserveRetryOrder } from './actions/request-retry.mjs'
import { validateDeliverySources } from './rule-spec.mjs'
import { ruleFrame } from './conditions/evaluation.mjs'
import { createWarnOnce } from './shared.mjs'
import { preStepRegistrations } from './runtime/pre-step-registrations.mjs'
import { assemblyPolicies } from './runtime/assembly-policies.mjs'
import { toolStepPolicy } from './runtime/tool-step-policy.mjs'
import { scopeChainOf, scopeOf } from '@deepseek-ai/dsh-scope'
import { installToolStepAssembly } from './tool-step-assembly.mjs'
import { createHostControlAgent } from './host-control-agent.mjs'
import { createSectionPresentation } from './sections.mjs'

export function createRuleRuntime(ctx, options = {}) {
  const warnOnce = options.warnOnce ?? createWarnOnce(ctx, options.plugin ?? 'rule-engine')
  const preStep = preStepRegistrations(ctx, options, warnOnce)
  let active = true
  let records = new Map()
  let schedule = scheduleActions([], [])
  const sectionPresentation = createSectionPresentation(ctx, () => layers?.sectionNames() ?? [])
  const listeners = new Map()
  const ruleOwners = new WeakMap()
  const report = options.onOutcome === undefined ? undefined : (rule, channel, outcome) => options.onOutcome({ moduleId: ruleOwners.get(rule), ruleId: rule.id, channel, outcome })
  const assemblyFrames = new WeakMap()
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
  const bindings = createRuleBindings(ctx, {
    ...options, plugin: options.plugin ?? 'rule-engine', warnOnce, promotionPool: preStep.pool,
    hostControls, owners: ruleOwners, registerPreStep: preStep.registerPreStep,
  })
  const policies = assemblyPolicies(ctx, {
    options, warnOnce, assemblyFrame, schedule: () => schedule, sources: () => records.values(),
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
    policies.prepareSubagentParams({}, true)
    hostControls.preflight(preflight, 'after')
    const personaPlan = policies.preparePersona({}, true)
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
    if (personaPlan !== undefined) policies.commitPersona(personaPlan)
    preStep.releaseUnused()
    bindings.commit()
    layers?.commit(text)
  }

  let accepted = []
  const runtime = {
    replace(sources) {
      if (!active) throw new Error('rule runtime disposed')
      if (sources.length === accepted.length && sources.every((source, i) =>
        source.moduleId === accepted[i].moduleId && source.rules === accepted[i].rules)) return
      validateDeliverySources(sources)
      const finishRetries = preserveRetryOrder(ctx)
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
      } finally {
        finishRetries?.()
      }
    },
    ...toolStepPolicy(ctx, {
      options, hostControls, assemblyFrame, resetFrame: context => assemblyFrames.delete(context),
      warnOnce, report, isActive: () => active, currentSchedule: () => schedule, policies,
    }),
    needsProgramRoot() {
      return schedule.toolSurfaces.length > 0 || schedule.descriptions.length > 0 || schedule.resultEdits.length > 0
        || [...records.values()].some(record => record.subagentParams.length > 0 || hostControls.has(record))
    },
    dispose() {
      if (!active) return
      active = false
      sectionPresentation.dispose()
      releaseAssembly?.()
      policies.dispose()
      bindings.dispose()
      records.clear()
      layers?.dispose()
      for (const release of listeners.values()) release()
      listeners.clear()
      schedule = scheduleActions([], [])
      accepted = []
      preStep.dispose()
      hostControls.dispose()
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
