import type { Fields, ConditionInput, Predicate } from '../compile/condition-tree.ts'
import type { ConditionContext } from './index.ts'
import { agentOf } from './subject.ts'
import { UNAVAILABLE } from './availability.ts'

export function createManifestPredicate(options: Fields = {}, context: ConditionContext = {}) {
  const unknown = Object.keys(options).filter((key) => key !== 'ok')
  if (unknown.length > 0) throw new TypeError(`predicates: manifest does not take ${unknown.join(', ')}`)
  if (typeof options.ok !== 'boolean') throw new TypeError('predicates: manifest ok must be a boolean')
  const expected = options.ok
  const reader = context.manifestCheck
  const moduleId = context.moduleId
  const predicate: Predicate = () => {
    if (reader === undefined || typeof reader.read !== 'function') return UNAVAILABLE
    if (typeof moduleId !== 'string' || moduleId.length === 0) return UNAVAILABLE
    const observed = reader.read(moduleId)
    return typeof observed === 'boolean' ? observed === expected : UNAVAILABLE
  }
  predicate.kind = 'manifest'
  return predicate
}

export function createMemoryPredicate(options: Fields = {}, context: ConditionContext = {}) {
  if (Object.keys(options).some(key => key !== 'pending') || options.pending !== true) throw new TypeError('predicates: memory requires pending: true')
  const predicate: Predicate = (payload: ConditionInput) => {
    predicate.memoryReminders = []
    if (typeof context.memoryReminder?.read !== 'function' || !context.moduleId) return UNAVAILABLE
    const fact = context.memoryReminder.read(context.moduleId, agentOf(payload))
    if (fact?.due === true) predicate.memoryReminders = [{ ...fact, predicate, moduleId: context.moduleId }]
    return typeof fact?.due === 'boolean' ? fact.due : UNAVAILABLE
  }
  predicate.kind = 'memory'
  return predicate
}
