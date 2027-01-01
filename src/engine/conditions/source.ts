import type { Fields, ConditionInput, Predicate } from '../compile/condition-tree.ts'
import { optionalBoolean } from './values.ts'
import { conditionInputAvailable, UNAVAILABLE } from './availability.ts'
import { pluginIdentityOf } from '../delivery.ts'

function sourceChannel(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string' && value.length > 0) return [value]
  if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && item.length > 0)) {
    return [...new Set(value)]
  }
  throw new TypeError(`predicates: ${field} must be a non-empty string or an array of non-empty strings`)
}

export function createSourcePredicate(options: Fields = {}) {
  const kinds = sourceChannel(options.kind, 'kind')
  const plugins = sourceChannel(options.plugin, 'plugin')
  if (kinds === undefined && plugins === undefined) {
    throw new TypeError('predicates: a source predicate needs kind or plugin')
  }
  const caseSensitive = optionalBoolean(options.caseSensitive, 'caseSensitive', true)
  const match = options.match ?? 'exact'
  if (match !== 'exact' && match !== 'prefix') {
    throw new TypeError('predicates: source match must be "exact" or "prefix"')
  }
  const normalize = (value: string) => (caseSensitive ? value : value.toLowerCase())
  const asSet = (list?: string[]) => (list === undefined ? undefined : new Set(list.map(normalize)))
  const kindSet = asSet(kinds)
  const pluginSet = asSet(plugins)
  const channelHit = (value: unknown, allowed?: Set<string>) => {
    if (allowed === undefined) return true
    if (typeof value !== 'string' || value.length === 0) return false
    const normalized = normalize(value)
    if (match === 'exact') return allowed.has(normalized)
    for (const prefix of allowed) {
      if (normalized.startsWith(prefix)) return true
    }
    return false
  }
  const predicate: Predicate = (payload: ConditionInput) => {
    if (!conditionInputAvailable('source', options, payload)) return UNAVAILABLE
    const source = payload?.source
    return channelHit(source?.kind, kindSet) && channelHit(pluginIdentityOf(source), pluginSet)
  }
  predicate.kind = 'source'
  return predicate
}
