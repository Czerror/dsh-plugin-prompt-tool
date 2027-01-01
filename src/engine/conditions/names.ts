import { normalizeDataTools } from '../../shared/capabilities/catalog.ts'
import type { Fields, ConditionInput } from '../compile/condition-tree.ts'
import { nameList, optionalBoolean } from './values.ts'
import { conditionInputAvailable, UNAVAILABLE } from './availability.ts'

export function createNameListPredicate(options: Fields = {}) {
  const allow = nameList(options.allow, 'allow')
  const deny = nameList(options.deny, 'deny')
  const caseSensitive = optionalBoolean(options.caseSensitive, 'caseSensitive', true)
  const normalize = (name: string) => (caseSensitive ? name : name.toLowerCase())
  const allowSet = allow === undefined ? undefined : normalizeDataTools(new Set(allow.map(normalize)), 'allow')
  const denySet = deny === undefined ? undefined : normalizeDataTools(new Set(deny.map(normalize)), 'deny')
  const predicate = (payload: ConditionInput | string) => {
    if (!conditionInputAvailable('names', options, payload)) return UNAVAILABLE
    const name = typeof payload === 'string' ? payload : payload?.name
    const value = normalize(name!)
    if (denySet !== undefined && denySet.has(value)) return false
    if (allowSet !== undefined && !allowSet.has(value)) return false
    return true
  }
  predicate.kind = 'names'
  return predicate
}
