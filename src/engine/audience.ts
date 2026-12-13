import { COMPOSITE_OPERATORS } from './anchor-match.ts'
import { record } from './registry/definitions.ts'

export const AUDIENCE_ALL = Object.freeze(['main', 'subagent'] as const)
export type RuleAudience = typeof AUDIENCE_ALL[number]
type Audiences = Set<RuleAudience>
interface AudienceInfo { audiences: Audiences; exact: boolean }

export const isAudience = (value: unknown): value is RuleAudience => value === 'main' || value === 'subagent'

export function intersectAudiences(left: Audiences, right: Audiences): Audiences
export function intersectAudiences(left: Audiences | undefined, right: Audiences | undefined): Audiences | undefined
export function intersectAudiences(left: Audiences | undefined, right: Audiences | undefined) {
  if (left === undefined) return right
  if (right === undefined) return left
  return new Set([...left].filter(audience => right.has(audience)))
}

const complementAudiences = (audiences: Audiences) => new Set(AUDIENCE_ALL.filter(audience => !audiences.has(audience)))

function audienceInfo(tree: unknown): AudienceInfo | undefined {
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
    switch (operator) {
      case 'all': {
        if (!Array.isArray(value)) return undefined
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
        if (!Array.isArray(value)) return undefined
        const audiences = new Set<RuleAudience>()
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
        if (!Array.isArray(value)) return undefined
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

export function audienceOf(tree: unknown) {
  return audienceInfo(tree)?.audiences
}
