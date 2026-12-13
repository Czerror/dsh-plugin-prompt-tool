import { TurnLimits } from '#rule-engine/execution/turn-limits'
import { wireTriggerObservers } from '../trigger.mjs'
import { bindRule, sourceError } from './bind-rule.mjs'

function retireBindings(module, replacement) {
  if (module.record?.source.rules === replacement?.rules && replacement) return
  for (const [index, binding] of module.resources) {
    if (replacement?.rules[index] === binding.rule) continue
    binding.dispose()
    module.resources.delete(index)
    module.bindings[index] = undefined
  }
  module.record = undefined
}

function bindSource(ctx, source, module, dependencies) {
  if (module.record) return module.record
  const { moduleId, rules } = source
  const record = {
    source, handlers: [], personas: [], subagentParams: [], text: [], hostControls: new Map(),
    observers: [], configs: [], ruleActions: [], budgetKeys: [],
  }
  const ids = new Set()
  for (const [ruleIndex, rule] of rules.entries()) {
    if (rule.enabled === false || rule.executionScope === 'process') continue
    if (ids.has(rule.id)) throw sourceError(new TypeError(`duplicate rule ${rule.id}`), moduleId)
    ids.add(rule.id)
    let binding = module.bindings[ruleIndex]
    if (binding?.rule !== rule) {
      dependencies.owners.set(rule, moduleId)
      binding = bindRule(ctx, { moduleId, ruleIndex, rule }, dependencies)
      module.bindings[ruleIndex] = binding
      if (binding.dispose) module.resources.set(ruleIndex, binding)
    }
    for (const field of ['handlers', 'personas', 'subagentParams', 'text', 'observers', 'configs', 'ruleActions', 'budgetKeys']) {
      for (const value of binding[field]) record[field].push(value)
    }
    for (const [control, entries] of binding.hostControls) {
      if (!record.hostControls.has(control)) record.hostControls.set(control, [])
      record.hostControls.get(control).push(...entries)
    }
  }
  module.bindings.length = rules.length
  module.record = record
  return record
}

const same = (list, previous) => list.length === previous.length && list.every((item, i) => item === previous[i])

export function createRuleBindings(ctx, options) {
  const live = new Map()
  const limits = new TurnLimits(observe => ctx.on('session/event', observe))
  const dependencies = { ...options, ctx, limits }
  const staged = new Map()

  const synchronize = sources => {
    const desired = new Map()
    for (const source of sources) {
      const { moduleId } = source
      if (desired.has(moduleId)) throw sourceError(new TypeError(`duplicate rule source ${moduleId}`), moduleId)
      desired.set(moduleId, source)
    }
    for (const [id, module] of live) {
      retireBindings(module, desired.get(id))
      if (!desired.has(id)) live.delete(id)
    }
    const records = new Map()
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
      const active = new Set()
      for (const { record } of live.values()) for (const key of record.budgetKeys) active.add(key)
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
