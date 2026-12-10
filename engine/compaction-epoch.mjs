import { sessionState } from './shared.mjs'
import { historyEvents } from './history.mjs'

function reasoningClassifier(options = {}) {
  const flags = options.reasoningFlags ?? ''
  if (typeof flags !== 'string') throw new TypeError('reasoningFlags must be a string')
  const compile = (key) => {
    const pattern = options[key]
    if (pattern == null || pattern === '') return undefined
    if (typeof pattern !== 'string') throw new TypeError(`${key} must be a string`)
    return new RegExp(pattern, flags.includes('g') ? flags : `${flags}g`)
  }
  const positive = compile('reasoningPattern')
  const negative = compile('reasoningNegativePattern')
  return text => {
    const trimmed = String(text ?? '').trim()
    const we = positive === undefined ? 0 : [...trimmed.matchAll(positive)].length
    const letMe = negative === undefined ? 0 : [...trimmed.matchAll(negative)].length
    const metrics = { we, letMe }
    if (we > 0 && letMe === 0) return { label: 'minimal-like', score: 4, metrics }
    if (letMe > 0) return { label: 'standard-like', score: -4, metrics }
    return { label: 'ambiguous', score: 0, metrics }
  }
}

export function classifyReasoning(text, options = {}) { return reasoningClassifier(options)(text) }

function firstReasoningMatches(content, classify) {
  if (!Array.isArray(content)) return false
  const first = content.find((block) => block?.type === 'reasoning')
  return first !== undefined && classify(first.text).label === 'minimal-like'
}

export function hasAnchoredReasoning(content, options = {}) { return firstReasoningMatches(content, reasoningClassifier(options)) }

// shortcut: 以成功的 compaction/end 推断压缩；若宿主提供压缩边界 seq，应改读该信号。
export function isSuccessfulCompactionEnd(event) {
  return event?.type === 'compaction/end' && event.data?.error === undefined
}

export function createEpochPromotion(promoteEvents, options = {}) {
  const includeSubagents = options.includeSubagents === true
  const promoteGate = options.promoteGate === true
  const promoteAfterFirstResponse = options.promoteAfterFirstResponse === true
  const promoteAfterFirstTool = options.promoteAfterFirstTool === true
  const classify = reasoningClassifier(options)
  const maxPromoteSteps = options.maxPromoteSteps
  const promote = new Set(promoteEvents)
  const gated = promoteGate || promoteAfterFirstResponse || promoteAfterFirstTool
  const freshEntry = (boundary) => ({
    boundary,
    promoted: false,
    toolCalled: false,
    responded: false,
    anchored: false,
    turnEnded: false,
    steps: 0,
  })

  const state = sessionState(undefined, () => freshEntry(-1))

  const decideGate = (entry) => {
    if (entry.promoted) return true
    if (entry.toolCalled && !promoteGate) return true
    if (entry.toolCalled && entry.steps >= 1 && promoteAfterFirstTool) return true
    if (entry.toolCalled && promoteGate && (entry.anchored || entry.steps >= maxPromoteSteps)) return true
    if (entry.toolCalled && promoteGate && promoteAfterFirstResponse && entry.turnEnded) return true
    if (!entry.toolCalled && entry.responded && promoteAfterFirstResponse) return true
    return false
  }

  const applyEvent = (entry, event) => {
    const seq = event.seq ?? 0
    if (isSuccessfulCompactionEnd(event)) return freshEntry(seq)
    if (seq <= entry.boundary) return entry
    if (gated) {
      if (event.type === 'tool/call') entry.toolCalled = true
      else if (event.type === 'step/start') entry.steps += 1
      else if (event.type === 'turn/end') entry.turnEnded = true
      else if (event.type === 'assistant/message') {
        entry.responded = true
        if (!entry.anchored) entry.anchored = firstReasoningMatches(event.data?.message?.content, classify)
      }
      if (decideGate(entry)) entry.promoted = true
      return entry
    }
    if (promote.has(event.type)) entry.promoted = true
    return entry
  }

  const scan = (session) => {
    let entry = freshEntry(-1)
    for (const event of historyEvents(session)) entry = applyEvent(entry, event)
    state.set(session, entry)
    return entry
  }

  return {
    /** @returns {{ boundary: number, promoted: boolean }} */
    status(agent) {
      if (agent === undefined) return { boundary: -1, promoted: true }
      const session = agent.session
      if (session === undefined) return { boundary: -1, promoted: true }
      if (!includeSubagents && (session.header?.delegationDepth ?? 0) > 0) return { boundary: -1, promoted: true }
      return state.peek(session) ?? scan(session)
    },
    observe(session, event) {
      const entry = state.peek(session)
      if (entry === undefined) return
      const next = applyEvent(entry, event)
      if (next !== entry) state.set(session, next)
    },
  }
}
