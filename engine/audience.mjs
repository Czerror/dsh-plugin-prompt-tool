import { COMPOSITE_OPERATORS } from './conditions/operators.mjs'
import { record } from './record.mjs'

export const AUDIENCE_ALL = Object.freeze(['main', 'subagent'])

export const isAudience = value => AUDIENCE_ALL.includes(value)

export function intersectAudiences(left, right) {
  if (left === undefined) return right
  if (right === undefined) return left
  return new Set([...left].filter(audience => right.has(audience)))
}

const complementAudiences = audiences => new Set(AUDIENCE_ALL.filter(audience => !audiences.has(audience)))

function audienceInfo(tree) {
  if (!record(tree)) return undefined
  if (record(tree.scope)) {
    const { audience, modelScope } = tree.scope
    if (isAudience(audience)) {
      return { audiences: new Set([audience]), exact: modelScope === undefined || modelScope === 'all' }
    }
  }
  for (const operator of COMPOSITE_OPERATORS) {
    const value = tree[operator]
    if (value === undefined) continue
    if (operator !== 'not' && !Array.isArray(value)) return undefined
    switch (operator) {
      case 'all': {
        let audiences = new Set(AUDIENCE_ALL)
        let exact = true
        for (const child of value) {
          const childInfo = audienceInfo(child)
          if (childInfo === undefined) {
            exact = false
            continue
          }
          audiences = intersectAudiences(audiences, childInfo.audiences)
          if (!childInfo.exact) exact = false
        }
        return { audiences, exact }
      }
      case 'any': {
        const audiences = new Set()
        for (const child of value) {
          const childInfo = audienceInfo(child)
          if (childInfo === undefined || !childInfo.exact) return undefined
          for (const audience of childInfo.audiences) audiences.add(audience)
        }
        return { audiences, exact: true }
      }
      case 'not': {
        const childInfo = audienceInfo(value)
        if (childInfo === undefined || !childInfo.exact) return undefined
        return { audiences: complementAudiences(childInfo.audiences), exact: true }
      }
      case 'notAny': {
        const childInfo = audienceInfo({ any: value })
        if (childInfo === undefined || !childInfo.exact) return undefined
        return { audiences: complementAudiences(childInfo.audiences), exact: true }
      }
      default:
        return undefined
    }
  }
  return undefined
}

export function audienceOf(tree) {
  return audienceInfo(tree)?.audiences
}
