import { freezeDefinition } from '../registry/definitions.ts'
import { isDeepStrictEqual } from 'node:util'
import type { CompiledRule, CompileRulesOptions, RulePlan } from './rule-definition.ts'

interface Inputs {
  moduleId?: string
  moduleName?: string
  strategyDir?: string
  recursive?: boolean
  variables?: Record<string, string>
  variablesEnabled?: boolean
}

const plans = new WeakMap<RulePlan, Inputs>()
const externalContent = new WeakSet<CompiledRule>()

export function rulePlanBuilder(options: CompileRulesOptions, previous?: RulePlan) {
  const inputs: Inputs = {
    moduleId: options.moduleId ?? options.sourceModuleId,
    moduleName: options.moduleName,
    strategyDir: options.promptConfigOptions?.strategyDir,
    recursive: options.contextActivationRecursive,
    variables: options.variables,
    variablesEnabled: options.variablesEnabled,
  }
  const prior = previous && plans.get(previous)
  const reuse = previous && prior && inputs.moduleId === prior.moduleId && inputs.moduleName === prior.moduleName
    ? new Map(previous.map(rule => [rule.id, rule])) : undefined
  const variablesChanged = prior && (inputs.variablesEnabled !== prior.variablesEnabled ||
    !isDeepStrictEqual(inputs.variables, prior.variables))

  const withRevision = (rule: CompiledRule, revision: string | undefined): CompiledRule =>
    rule.definitionRevision === revision ? rule : Object.freeze({ ...rule, definitionRevision: revision })

  function lookup(spec: { id: string }, sequence: number, revision: string | undefined): CompiledRule | undefined {
    const rule = reuse?.get(spec.id)
    if (rule === undefined || externalContent.has(rule)
      || rule.sequence !== sequence || !isDeepStrictEqual(rule.definition, spec)) return undefined
    if (variablesChanged && Object.hasOwn(rule, 'variables')) return undefined
    if (inputs.strategyDir !== prior?.strategyDir && rule.actions.some(action => action.compiledConfig)) return undefined
    if (inputs.recursive !== prior?.recursive && rule.actions.some(action => action.compiledConfig?.strategy === 'context-activation')) return undefined
    return withRevision(rule, revision)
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
        const old = reuse?.get(rule.id)
        const candidate = old && withRevision(old, rule.definitionRevision)
        if (candidate && isDeepStrictEqual(candidate, rule)) {
          rules[index] = candidate
          externalContent.add(candidate)
          continue
        }
        externalContent.add(rule)
      }
      freezeDefinition(rule)
    }
    plans.set(rules, structuredClone(inputs))
    return Object.freeze(rules)
  }

  return { lookup, finish }
}
