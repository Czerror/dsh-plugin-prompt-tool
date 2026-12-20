import { record } from '../registry/definitions.ts'
import type { Fields, ConditionInput, Predicate } from '../compile/condition-tree.ts'
import type { ConditionContext } from './index.ts'
import { UNAVAILABLE } from './availability.ts'
import { agentOf } from './subject.ts'

const OPS = new Set(['eq', 'ne', 'in', 'gt', 'gte', 'lt', 'lte', 'present', 'absent'])
const SCOPES = new Set(['effective', 'session', 'module', 'global', 'runtime'])

export const VARIABLE_DEFAULTS = Object.freeze({ op: 'eq', scope: 'effective' })
export const VARIABLE_OPTIONS = Object.freeze({ op: [...OPS], scope: [...SCOPES] })

function numeric(text: string) {
  if (text.trim().length === 0) return undefined
  const value = Number(text)
  return Number.isFinite(value) ? value : undefined
}

export function variableComparison(options: Fields) {
  const op = options.op ?? VARIABLE_DEFAULTS.op
  if (typeof op !== 'string' || !OPS.has(op)) {
    throw new TypeError(`predicates: variable op must be one of ${[...OPS].join(', ')}`)
  }
  let expected: string | string[] | undefined
  if (op === 'present' || op === 'absent') {
    if (options.value !== undefined) throw new TypeError(`predicates: variable ${op} does not take value`)
  } else if (op === 'in') {
    if (!Array.isArray(options.value) || options.value.length === 0
      || options.value.some((item) => typeof item !== 'string')) {
      throw new TypeError('predicates: variable in needs a non-empty array of strings')
    }
    expected = options.value
  } else {
    if (typeof options.value !== 'string') throw new TypeError('predicates: variable value must be a string')
    expected = options.value
  }
  return (actual: string | undefined) => {
    if (op === 'present') return actual !== undefined
    if (op === 'absent') return actual === undefined
    if (actual === undefined) return false
    if (op === 'eq') return actual === expected
    if (op === 'ne') return actual !== expected
    if (op === 'in') return Array.isArray(expected) && expected.includes(actual)
    if (typeof expected !== 'string') return false
    const left = numeric(actual)
    const right = numeric(expected)
    if (left === undefined || right === undefined) return false
    if (op === 'gt') return left > right
    if (op === 'gte') return left >= right
    if (op === 'lt') return left < right
    return left <= right
  }
}

export function createVariablePredicate(options: Fields = {}, context: { store?: ConditionContext['variableStore']; moduleId?: string } = {}) {
  const key = options.key
  if (typeof key !== 'string' || key.length === 0) throw new TypeError('predicates: variable key must be a non-empty string')
  const scope = options.scope ?? VARIABLE_DEFAULTS.scope
  if (typeof scope !== 'string' || !SCOPES.has(scope)) {
    throw new TypeError(`predicates: variable scope must be one of ${[...SCOPES].join(', ')}`)
  }
  const compare = variableComparison(options)
  const store = context.store
  const moduleId = context.moduleId
  const predicate: Predicate = (payload: ConditionInput) => {
    if (store === undefined || typeof store.read !== 'function') return UNAVAILABLE
    if (typeof moduleId !== 'string' || moduleId.length === 0) return UNAVAILABLE
    const readContext = { agent: agentOf(payload), signal: payload?.signal }
    let state, runtimeValue
    try {
      state = store.read(moduleId, readContext)
      if (scope === 'runtime') runtimeValue = store.readRuntime?.(moduleId, key, readContext)
    } catch { return UNAVAILABLE }
    if (!record(state) || state.enabled === false) return UNAVAILABLE
    if (scope === 'runtime' && typeof runtimeValue !== 'string') return UNAVAILABLE
    const values = scope === 'runtime' ? { [key]: runtimeValue } : scope === 'session' ? state.session : scope === 'global' ? state.global : scope === 'module' ? state.module : state.effective
    if (!record(values)) return UNAVAILABLE
    const present = Object.hasOwn(values, key)
    const actual = values[key]
    if (!present) return compare(undefined)
    return typeof actual === 'string' && compare(actual)
  }
  predicate.kind = 'variable'
  return predicate
}
