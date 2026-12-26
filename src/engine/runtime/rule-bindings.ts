import type { Context } from '@deepseek-ai/cordis'
import type { RuleSourceLike } from '../rule-runtime.ts'
import type { BindingOptions, RuleBinding, RuleContributions } from './bind-rule.ts'
import type { preStepRegistrations } from './pre-step-registrations.ts'
import { TurnLimits } from '../execution/turn-limits.ts'
import { wireTriggerObservers } from '../trigger.ts'
import { bindRule, sourceError } from './bind-rule.ts'

export interface RuleRecord extends RuleContributions { source: RuleSourceLike }
interface ModuleBindings {
  record?: RuleRecord
  resources: Map<number, RuleBinding>
  bindings: (RuleBinding | undefined)[]
}
type Registration = Pick<RuleContributions, 'observers' | 'configs' | 'ruleActions'> & { dispose(): void }

function retireBindings(module: ModuleBindings, replacement?: RuleSourceLike) {
  if (module.record?.source.rules === replacement?.rules && replacement) return
  for (const [index, binding] of module.resources) {
    if (replacement?.rules[index] === binding.input) continue
    binding.dispose!()
    module.resources.delete(index)
    module.bindings[index] = undefined
  }
  module.record = undefined
}

function append<T>(target: T[], values: T[]) {
  for (const value of values) target.push(value)
}

function bindSource(ctx: Context, source: RuleSourceLike, module: ModuleBindings, dependencies: Parameters<typeof bindRule>[2]) {
  if (module.record) return module.record
  const { moduleId, rules } = source
  const record: RuleRecord = {
    source, handlers: [], personas: [], subagentParams: [], text: [], hostControls: new Map(),
    observers: [], configs: [], ruleActions: [], budgetKeys: [],
  }
  const ids = new Set<string>()
  for (const [ruleIndex, rule] of rules.entries()) {
    if (rule.enabled === false || rule.executionScope === 'process') {
      module.bindings[ruleIndex] = undefined
      continue
    }
    if (ids.has(rule.id)) throw sourceError(new TypeError(`duplicate rule ${rule.id}`), moduleId)
    ids.add(rule.id)
    let binding = module.bindings[ruleIndex]
    if (binding?.input !== rule) {
      binding = bindRule(ctx, { moduleId, ruleIndex, rule }, dependencies)
      module.bindings[ruleIndex] = binding
      if (binding.dispose) module.resources.set(ruleIndex, binding)
    }
    append(record.handlers, binding.handlers)
    append(record.personas, binding.personas)
    append(record.subagentParams, binding.subagentParams)
    append(record.text, binding.text)
    append(record.observers, binding.observers)
    append(record.configs, binding.configs)
    append(record.ruleActions, binding.ruleActions)
    append(record.budgetKeys, binding.budgetKeys)
    for (const [control, entries] of binding.hostControls) {
      if (!record.hostControls.has(control)) record.hostControls.set(control, [])
      record.hostControls.get(control)!.push(...entries)
    }
  }
  module.bindings.length = rules.length
  module.record = record
  return record
}

const same = <T>(list: T[], previous: T[]) => list.length === previous.length && list.every((item, i) => item === previous[i])

export function createRuleBindings(ctx: Context, options: BindingOptions & Pick<ReturnType<typeof preStepRegistrations>, 'registerPreStep'>) {
  const live = new Map<string, ModuleBindings>()
  const limits = new TurnLimits(observe => ctx.on('session/event', observe))
  const dependencies = { ...options, ctx, limits }
  const staged = new Map<string, Registration>()

  const synchronize = (sources: readonly RuleSourceLike[]) => {
    const desired = new Map<string, RuleSourceLike>()
    for (const source of sources) {
      const { moduleId } = source
      if (desired.has(moduleId)) throw sourceError(new TypeError(`duplicate rule source ${moduleId}`), moduleId)
      desired.set(moduleId, source)
    }
    for (const [id, module] of live) {
      retireBindings(module, desired.get(id))
      if (!desired.has(id)) live.delete(id)
    }
    const records = new Map<string, RuleRecord>()
    for (const [id, source] of desired) {
      let module = live.get(id)
      if (!module) {
        module = { bindings: [], resources: new Map() }
        live.set(id, module)
      }
      records.set(id, bindSource(ctx, source, module, dependencies))
    }
    for (const [id, registration] of staged) {
      const record = records.get(id)
      if (record && same(record.observers, registration.observers)
        && same(record.configs, registration.configs) && same(record.ruleActions, registration.ruleActions)) continue
      registration.dispose()
      staged.delete(id)
    }
    for (const [moduleId, { configs, ruleActions, observers }] of records) {
      if (staged.has(moduleId) || !(configs.length || ruleActions.length || observers.length)) continue
      const stop = wireTriggerObservers(ctx, observers, options)
      try {
        const release = configs.length || ruleActions.length ? options.registerPreStep(moduleId, configs, ruleActions) : undefined
        staged.set(moduleId, { configs, ruleActions, observers, dispose() { release?.(); stop?.() } })
      } catch (error) {
        stop?.()
        throw error
      }
    }
    return records
  }
  return {
    synchronize,
    commit() {
      const active = new Set<string>()
      for (const { record } of live.values()) for (const key of record!.budgetKeys) active.add(key)
      limits.retain(active)
    },
    dispose() {
      for (const registration of staged.values()) registration.dispose()
      staged.clear()
      for (const module of live.values()) retireBindings(module)
      live.clear()
      limits.retain(new Set())
    },
  }
}
