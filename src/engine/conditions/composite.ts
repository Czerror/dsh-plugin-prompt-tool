import type { Predicate, ConditionInput, Reminder } from '../compile/condition-tree.ts'
import { COMPOSITE_OPERATORS, MATCH_LOGIC } from '../anchor-match.ts'
import { UNAVAILABLE } from './availability.ts'

interface CompositeNode {
  [key: string]: Predicate | CompositeNode | (Predicate | CompositeNode)[]
}

export function composite(node: Predicate | CompositeNode): Predicate {
  if (typeof node === 'function') return node
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    throw new TypeError(`predicates: a composite must be a predicate or { ${COMPOSITE_OPERATORS.join(' | ')} }`)
  }
  const unknown = Object.keys(node).filter((key) => !COMPOSITE_OPERATORS.some(operator => operator === key))
  if (unknown.length > 0) {
    throw new TypeError(`predicates: unknown composite key(s) ${unknown.join(', ')} — allowed: ${COMPOSITE_OPERATORS.join(', ')}`)
  }
  const declared = COMPOSITE_OPERATORS.filter((key) => node[key] !== undefined)
  if (declared.length !== 1) {
    throw new TypeError(`predicates: a composite node must declare exactly one of ${COMPOSITE_OPERATORS.join(', ')}`)
  }
  const operator = declared[0]!
  if (operator === MATCH_LOGIC.NOT) {
    const child = composite(node[operator] as Predicate | CompositeNode)
    const predicate: Predicate = (payload: ConditionInput) => {
      const result = child(payload)
      return result === UNAVAILABLE ? UNAVAILABLE : !result
    }
    predicate.kind = 'composite'
    if (typeof child.observe === 'function') {
      predicate.observe = (session, event) => child.observe!(session, event)
    }
    return predicate
  }
  const list = node[operator]
  if (!Array.isArray(list) || list.length === 0) {
    throw new TypeError(`predicates: composite ${operator} needs a non-empty array of predicates`)
  }
  const children = list.map(composite)
  const predicates: Record<string, (input: ConditionInput) => boolean | symbol> = {
    [MATCH_LOGIC.ANY]: (payload) => {
      predicate.memoryReminders = []
      let unknown = false
      for (const child of children) {
        const result = child(payload)
        if (result === UNAVAILABLE) unknown = true
        else if (result) { predicate.memoryReminders = child.memoryReminders ?? []; return true }
      }
      return unknown ? UNAVAILABLE : false
    },
    [MATCH_LOGIC.ALL]: (payload) => {
      predicate.memoryReminders = []
      const reminders: Reminder[] = []
      let unknown = false
      for (const child of children) {
        const result = child(payload)
        if (result === UNAVAILABLE) unknown = true
        else if (!result) return false
        if (result === true) reminders.push(...(child.memoryReminders ?? []))
      }
      if (!unknown) predicate.memoryReminders = reminders
      return unknown ? UNAVAILABLE : true
    },
    [MATCH_LOGIC.NOT_ANY]: (payload) => {
      let unknown = false
      for (const child of children) {
        const result = child(payload)
        if (result === UNAVAILABLE) unknown = true
        else if (result) return false
      }
      return unknown ? UNAVAILABLE : true
    },
  }
  const evaluate = predicates[operator]
  if (evaluate === undefined) {
    throw new TypeError(`predicates: composite ${operator} is not a supported operator`)
  }
  const predicate: Predicate = Object.assign(evaluate, { kind: 'composite' })
  const observers = children.filter((child) => typeof child.observe === 'function')
  if (observers.length > 0) {
    predicate.observe = (session, event) => {
      for (const child of observers) child.observe!(session, event)
    }
  }
  return predicate
}
