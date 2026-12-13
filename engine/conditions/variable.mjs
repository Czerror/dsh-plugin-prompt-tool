import { UNAVAILABLE } from './availability.mjs'
import { agentOf } from './subject.mjs'

const OPS = new Set(['eq', 'ne', 'in', 'gt', 'gte', 'lt', 'lte', 'present', 'absent'])
const SCOPES = new Set(['effective', 'session', 'module', 'global', 'runtime'])

export const VARIABLE_DEFAULTS = Object.freeze({ op: 'eq', scope: 'effective' })
export const VARIABLE_OPTIONS = Object.freeze({ op: [...OPS], scope: [...SCOPES] })

function numeric(text) {
  if (text.trim().length === 0) return undefined
  const value = Number(text)
  return Number.isFinite(value) ? value : undefined
}

/**
 * @param {object} options
 * @param {string} options.key
 * @param {'eq'|'ne'|'in'|'gt'|'gte'|'lt'|'lte'|'present'|'absent'} [options.op]
 * @param {string|string[]} [options.value]
 * @param {'effective'|'session'|'module'|'global'|'runtime'} [options.scope]
 * @param {{ store?: { read: (moduleId: string) => { module?: Record<string, string>, global?: Record<string, string>, effective?: Record<string, string>, enabled?: boolean } }, moduleId?: string }} [context]
 */
export function createVariablePredicate(options = {}, context = {}) {
  const key = options.key
  if (typeof key !== 'string' || key.length === 0) {
    throw new TypeError('predicates: variable key must be a non-empty string')
  }
  const op = options.op ?? VARIABLE_DEFAULTS.op
  if (!OPS.has(op)) {
    throw new TypeError(`predicates: variable op must be one of ${[...OPS].join(', ')}`)
  }
  const scope = options.scope ?? VARIABLE_DEFAULTS.scope
  if (!SCOPES.has(scope)) {
    throw new TypeError(`predicates: variable scope must be one of ${[...SCOPES].join(', ')}`)
  }
  let expected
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
  const store = context.store
  const moduleId = context.moduleId
  const predicate = payload => {
    if (store === undefined || typeof store.read !== 'function') return UNAVAILABLE
    if (typeof moduleId !== 'string' || moduleId.length === 0) return UNAVAILABLE
    const readContext = { agent: agentOf(payload), signal: payload?.signal }
    let state, runtimeValue
    try {
      state = store.read(moduleId, readContext)
      if (scope === 'runtime') runtimeValue = store.readRuntime?.(moduleId, key, readContext)
    } catch { return UNAVAILABLE }
    if (state === null || typeof state !== 'object' || state.enabled === false) return UNAVAILABLE
    if (scope === 'runtime' && typeof runtimeValue !== 'string') return UNAVAILABLE
    const values = scope === 'runtime' ? { [key]: runtimeValue } : scope === 'session' ? state.session : scope === 'global' ? state.global : scope === 'module' ? state.module : state.effective
    if (values === null || typeof values !== 'object' || Array.isArray(values)) return UNAVAILABLE
    const present = Object.hasOwn(values, key)
    if (op === 'present') return present
    if (op === 'absent') return !present
    if (!present) return false
    const actual = values[key]
    if (typeof actual !== 'string') return false
    if (op === 'eq') return actual === expected
    if (op === 'ne') return actual !== expected
    if (op === 'in') return expected.includes(actual)
    const left = numeric(actual)
    const right = numeric(expected)
    if (left === undefined || right === undefined) return false
    if (op === 'gt') return left > right
    if (op === 'gte') return left >= right
    if (op === 'lt') return left < right
    return left <= right
  }
  predicate.kind = 'variable'
  return predicate
}
