import { MATCH_LOGIC, createAnchorMatcher } from '../anchor-match.mjs'
import { findActionDelivery, visibleMessages } from '../delivery.mjs'
import { sessionOf } from './subject.mjs'
import { keyList, optionalBoolean } from './values.mjs'
import { UNAVAILABLE } from './availability.mjs'

export const ANCHOR_SUBJECTS = ['userMessage', 'assistantReasoning', 'assistantText', 'toolResult']
export const ANCHOR_FIELDS = Object.freeze(['subject', 'keys', 'secondaryKeys', 'caseSensitive', 'wholeWords', 'useRegex', 'logic', 'mode', 'wordBoundary', 'fallbackAfter', 'after'])

export const ANCHOR_DEFAULTS = Object.freeze({ subject: 'assistantReasoning', mode: 'prefix' })

function outputText(subject, event, message) {
  if (subject === 'userMessage') {
    if (event.type !== 'user/message' || message.role !== 'user' || message.source?.kind !== 'user' || message.source?.plugin !== undefined) return undefined
  } else if (subject === 'toolResult') {
    if (event.type !== 'tool/result') return undefined
  } else if (event.type !== 'assistant/message' || event.data?.interrupted === true) return undefined
  const type = subject === 'assistantReasoning' ? 'reasoning' : 'text'
  const blocks = (Array.isArray(message.content) ? message.content : []).filter(block => block?.type === type)
  return blocks.length === 0 ? undefined : blocks.map(block => typeof block.text === 'string' ? block.text : '').join('\n')
}

export function createAnchorPredicate(options = {}, context = {}) {
  for (const key of Object.keys(options)) if (!ANCHOR_FIELDS.includes(key)) throw new TypeError(`anchor: unknown field ${key}`)
  const subject = options.subject ?? ANCHOR_DEFAULTS.subject
  if (!ANCHOR_SUBJECTS.includes(subject)) throw new TypeError(`anchor.subject must be one of ${ANCHOR_SUBJECTS.join(', ')}`)
  const mode = options.mode ?? ANCHOR_DEFAULTS.mode
  if (!['prefix', 'scan'].includes(mode)) throw new TypeError('anchor.mode must be prefix or scan')
  if (mode === 'prefix' && ['secondaryKeys', 'caseSensitive', 'wholeWords', 'useRegex', 'logic', 'wordBoundary'].some(key => options[key] !== undefined)) {
    throw new TypeError('anchor prefix matches literal keys only; use scan for other matching options')
  }
  if (options.logic !== undefined && !Object.values(MATCH_LOGIC).includes(options.logic)) throw new TypeError('anchor.logic is invalid')
  const fallbackAfter = options.fallbackAfter
  if (fallbackAfter !== undefined && (!Number.isSafeInteger(fallbackAfter) || fallbackAfter <= 0)) throw new TypeError('anchor.fallbackAfter must be a positive integer')
  if (options.after !== undefined && (options.after === null || typeof options.after !== 'object' || Array.isArray(options.after)
    || Object.keys(options.after).some(key => key !== 'action') || typeof options.after.action !== 'string' || options.after.action.trim().length === 0)) {
    throw new TypeError('anchor.after must be { action: non-empty string }')
  }
  const matcher = createAnchorMatcher({
    keys: keyList(options.keys, 'anchor.keys'),
    secondaryKeys: keyList(options.secondaryKeys, 'anchor.secondaryKeys'),
    caseSensitive: optionalBoolean(options.caseSensitive, 'anchor.caseSensitive', false),
    wholeWords: optionalBoolean(options.wholeWords, 'anchor.wholeWords', false),
    useRegex: optionalBoolean(options.useRegex, 'anchor.useRegex', undefined),
    logic: options.logic,
    wordBoundary: options.wordBoundary,
    mode,
  })
  const predicate = payload => {
    const session = sessionOf(payload)
    if (typeof session?.snapshotEvents !== 'function') return UNAVAILABLE
    const messages = visibleMessages(session)
    let start
    if (options.after !== undefined) {
      const target = context.resolveAction?.(options.after.action)
      if (target === undefined) return UNAVAILABLE
      start = findActionDelivery(session, target, messages)
      if (start === undefined) return UNAVAILABLE
    }
    let outputs = 0
    for (const { event, seq, message } of messages) {
      if (start !== undefined && seq <= start.seq) continue
      const text = outputText(subject, event, message)
      if (text === undefined) continue
      if (matcher.scan(text).active) return true
      if (fallbackAfter !== undefined && ++outputs >= fallbackAfter) return true
    }
    return false
  }
  predicate.kind = 'anchor'
  return predicate
}
