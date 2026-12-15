import type { Fields, ConditionInput } from '../compile/condition-tree.ts'
import { MATCH_LOGIC, createAnchorMatcher, type AnchorOptions } from '../anchor-match.ts'
import { subjectTextOf } from '../condition-facts.ts'
import { keyList } from './values.ts'
import { conditionInputAvailable, UNAVAILABLE } from './availability.ts'
const MATCH_FLAGS = ['caseSensitive', 'wholeWords', 'useRegex']
export const MATCH_OPTIONS = Object.freeze({ mode: ['scan', 'prefix'], logic: Object.values(MATCH_LOGIC), wordBoundary: ['ascii-token', 'unicode'] })
export const TEXT_DEFAULTS = Object.freeze({ mode: 'scan', logic: MATCH_LOGIC.ANY })

export function createTextPredicate(options: Fields & AnchorOptions & { subject?: string } = {}) {
  if (options.stWords !== undefined) throw new TypeError('stWords 已退役，请显式转换为 wordBoundary')
  if (options.wordBoundary !== undefined && !MATCH_OPTIONS.wordBoundary.includes(options.wordBoundary)) throw new TypeError('wordBoundary 必须是 ascii-token 或 unicode')
  const keys = keyList(options.keys, 'keys')
  const secondaryKeys = keyList(options.secondaryKeys, 'secondaryKeys')
  const bounds = ['minChars', 'maxChars'].map(field => {
    const value = options[field]
    if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)) {
      throw new TypeError(`predicates: ${field} must be a non-negative safe integer`)
    }
    return value
  })
  const [minChars, maxChars] = bounds
  if (minChars !== undefined && maxChars !== undefined && minChars > maxChars) {
    throw new TypeError('predicates: minChars cannot exceed maxChars')
  }
  const hasKeys = keys.length > 0 || secondaryKeys.length > 0
  if (!hasKeys && minChars === undefined && maxChars === undefined) {
    throw new TypeError('predicates: a text predicate needs a non-empty key or minChars/maxChars')
  }
  const logic = options.logic ?? TEXT_DEFAULTS.logic
  if (!MATCH_OPTIONS.logic.includes(logic)) {
    throw new TypeError(`predicates: logic must be one of ${MATCH_OPTIONS.logic.join(', ')}`)
  }
  const mode = options.mode ?? TEXT_DEFAULTS.mode
  if (!MATCH_OPTIONS.mode.includes(mode)) {
    throw new TypeError(`predicates: mode must be one of ${MATCH_OPTIONS.mode.join(', ')}`)
  }
  for (const field of MATCH_FLAGS) {
    if (options[field] !== undefined && typeof options[field] !== 'boolean') {
      throw new TypeError(`predicates: ${field} must be a boolean when present`)
    }
  }
  const matcher = createAnchorMatcher({
    keys,
    secondaryKeys,
    caseSensitive: options.caseSensitive === true,
    wholeWords: options.wholeWords === true,
    useRegex: options.useRegex,
    logic,
    mode,
    wordBoundary: options.wordBoundary,
  })
  const subject = options.subject
  const predicate = (payload: ConditionInput | string) => {
    if (!conditionInputAvailable('text', options, payload)) return UNAVAILABLE
    const text = typeof payload === 'string' ? payload : subjectTextOf(subject, payload)
    return (minChars === undefined || text.length >= minChars)
      && (maxChars === undefined || text.length <= maxChars)
      && (!hasKeys || matcher.scan(text).active === true)
  }
  predicate.kind = 'text'
  return predicate
}
