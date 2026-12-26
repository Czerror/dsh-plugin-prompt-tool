import type { Fields, ConditionInput, Predicate } from '../compile/condition-tree.ts'
import type { ConditionContext } from './index.ts'
import { MATCH_LOGIC, createAnchorMatcher, type AnchorOptions } from '../anchor-match.ts'
import { findActionDelivery, type visibleMessages } from '../delivery.ts'
import { frameHistory } from '../../internal/history-view.ts'
import { sessionOf } from './subject.ts'
import { keyList, optionalBoolean } from './values.ts'
import { UNAVAILABLE } from './availability.ts'

export const ANCHOR_SUBJECTS = ['userMessage', 'assistantReasoning', 'assistantText', 'toolResult']
export const ANCHOR_FIELDS = Object.freeze(['subject', 'keys', 'secondaryKeys', 'caseSensitive', 'wholeWords', 'useRegex', 'logic', 'mode', 'wordBoundary', 'fallbackAfter', 'after'])

export const ANCHOR_DEFAULTS = Object.freeze({ subject: 'assistantReasoning', mode: 'prefix' })

type Visible = ReturnType<typeof visibleMessages>[number]
function outputText(subject: string, event: Visible['event'] & { type?: string }, message: Visible['message']) {
  if (subject === 'userMessage') {
    if (event.type !== 'user/message' || message.role !== 'user' || message.source?.kind !== 'user' || message.source?.plugin !== undefined) return undefined
  } else if (subject === 'toolResult') {
    if (event.type !== 'tool/result') return undefined
  } else if (event.type !== 'assistant/message' || (event.data as { interrupted?: boolean } | undefined)?.interrupted === true) return undefined
  const type = subject === 'assistantReasoning' ? 'reasoning' : 'text'
  const content: { type?: string; text?: string }[] = Array.isArray(message.content) ? message.content : []
  const blocks = content.filter(block => block?.type === type)
  return blocks.length === 0 ? undefined : blocks.map(block => typeof block.text === 'string' ? block.text : '').join('\n')
}

export function createAnchorPredicate(options: Fields & AnchorOptions & { subject?: string } = {}, context: ConditionContext = {}) {
  for (const key of Object.keys(options)) if (!ANCHOR_FIELDS.includes(key)) throw new TypeError(`anchor: unknown field ${key}`)
  const subject = options.subject ?? ANCHOR_DEFAULTS.subject
  if (typeof subject !== 'string' || !ANCHOR_SUBJECTS.includes(subject)) throw new TypeError(`anchor.subject must be one of ${ANCHOR_SUBJECTS.join(', ')}`)
  const mode = options.mode ?? ANCHOR_DEFAULTS.mode
  if (!['prefix', 'scan'].includes(mode)) throw new TypeError('anchor.mode must be prefix or scan')
  if (mode === 'prefix' && ['secondaryKeys', 'caseSensitive', 'wholeWords', 'useRegex', 'logic', 'wordBoundary'].some(key => options[key] !== undefined)) {
    throw new TypeError('anchor prefix matches literal keys only; use scan for other matching options')
  }
  if (options.logic !== undefined && !Object.values(MATCH_LOGIC).includes(options.logic)) throw new TypeError('anchor.logic is invalid')
  const fallbackAfter = options.fallbackAfter
  if (fallbackAfter !== undefined && (typeof fallbackAfter !== 'number' || !Number.isSafeInteger(fallbackAfter) || fallbackAfter <= 0)) throw new TypeError('anchor.fallbackAfter must be a positive integer')
  const after = options.after
  if (after !== undefined && (after === null || typeof after !== 'object' || Array.isArray(after)
    || Object.keys(after).some(key => key !== 'action') || !('action' in after) || typeof after.action !== 'string' || after.action.trim().length === 0)) {
    throw new TypeError('anchor.after must be { action: non-empty string }')
  }
  const afterAction = after?.action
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
  const predicate: Predicate = (payload: ConditionInput) => {
    const session = sessionOf(payload)
    if (typeof session?.snapshotEvents !== 'function') return UNAVAILABLE
    const messages = frameHistory(session, payload).messages
    let start
    if (typeof afterAction === 'string') {
      const target = context.resolveAction?.(afterAction)
      if (target === undefined) return UNAVAILABLE
      const deliverySession: Pick<typeof session, 'id'> = session
      start = findActionDelivery(deliverySession, target, messages)
      if (start === undefined) return UNAVAILABLE
    }
    let outputs = 0
    for (const entry of messages) {
      if (start !== undefined) {
        if (entry === start) start = undefined
        continue
      }
      const { event, message } = entry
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
