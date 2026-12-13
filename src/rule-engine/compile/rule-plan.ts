import { isDeepStrictEqual } from 'node:util'
import type { CompiledRule, CompileRulesOptions, RulePlan } from '../../../engine/rule-spec.mjs'

interface Inputs {
  moduleId?: string
  strategyDir?: string
  recursive?: boolean
  variables?: Record<string, string>
  variablesEnabled?: boolean
}

const plans = new WeakMap<RulePlan, { inputs: Inputs; sources: Map<string, unknown> }>()

function freeze(value: unknown): void {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return
  Object.freeze(value)
  const fields = value as Record<string, unknown>
  for (const key in fields) if (Object.hasOwn(fields, key)) freeze(fields[key])
}

export function rulePlanBuilder(options: CompileRulesOptions, previous?: RulePlan) {
  const inputs: Inputs = {
    moduleId: options.moduleId ?? options.sourceModuleId,
    strategyDir: options.promptConfigOptions?.strategyDir,
    recursive: options.contextActivationRecursive,
    variables: options.variables,
    variablesEnabled: options.variablesEnabled,
  }
  const prior = previous && plans.get(previous)
  const reuse = previous && prior && inputs.moduleId === prior.inputs.moduleId
    ? new Map(previous.map(rule => [rule.id, rule])) : undefined
  const variablesChanged = prior && (inputs.variablesEnabled !== prior.inputs.variablesEnabled ||
    !isDeepStrictEqual(inputs.variables, prior.inputs.variables))
  const sources = new Map<string, unknown>()

  function lookup(spec: { id: string }, sequence: number, revision: string | undefined): CompiledRule | undefined {
    const rule = reuse?.get(spec.id)
    const source = prior?.sources.get(spec.id)
    if (rule === undefined || rule.definitionRevision !== revision
      || rule.sequence !== sequence || !isDeepStrictEqual(source, spec)) return undefined
    if (variablesChanged && Object.hasOwn(rule, 'variables')) return undefined
    if (inputs.strategyDir !== prior?.inputs.strategyDir && rule.actions.some(action => action.compiledConfig)) return undefined
    if (inputs.recursive !== prior?.inputs.recursive && rule.actions.some(action => action.compiledConfig?.strategy === 'context-activation')) return undefined
    sources.set(spec.id, source)
    return rule
  }

  function snapshot<T extends { id: string }>(source: T): T {
    const copy = structuredClone(source)
    sources.set(source.id, copy)
    return copy
  }

  function finish(rules: CompiledRule[]): RulePlan {
    const ids = new Set<string>()
    for (const [index, rule] of rules.entries()) {
      for (const action of rule.actions) {
        const id = action.compiledConfig?.id
        if (typeof id !== 'string') continue
        if (ids.has(id)) throw new TypeError(`rule-engine: duplicate prompt config id ${JSON.stringify(id)}`)
        ids.add(id)
      }
      if (Object.isFrozen(rule)) continue
      if (rule.actions.some(action => action.templateFile !== undefined || action.compiledConfig && (action.config as Record<string, unknown>).templateFile !== undefined)) {
        sources.delete(rule.id)
        const old = reuse?.get(rule.id)
        if (old && isDeepStrictEqual(old, rule)) { rules[index] = old; continue }
      }
      freeze(rule)
    }
    plans.set(rules, { inputs: structuredClone(inputs), sources })
    return Object.freeze(rules)
  }

  return { lookup, snapshot, finish }
}
