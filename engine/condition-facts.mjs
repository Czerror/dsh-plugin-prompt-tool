import { currentEvents } from './history.mjs'
import { extractText } from './shared.mjs'

export function subjectTextOf(subject, payload) {
  if (payload === undefined || payload === null) return ''
  const field = SUBJECT_FIELDS[subject]
  return field !== undefined && typeof payload[field] === 'string' ? payload[field] : ''
}

export const SUBJECT_FIELDS = {
  toolArgs: 'argsText',
  toolResult: 'resultText',
  userMessage: 'userText',
  assistantText: 'assistantText',
  subagentInfo: 'subagentText',
}

export function toolArgsText(args) {
  if (typeof args === 'string') return args
  try {
    return JSON.stringify(args ?? {})
  } catch {
    return ''
  }
}

export function isConversationMessage(message) {
  if (message === null || typeof message !== 'object') return false
  if (message.source?.plugin !== undefined) return false
  return message.source?.kind === undefined || message.source.kind === 'user'
}

export function userMessagesText(messages) {
  if (!Array.isArray(messages)) return ''
  return messages
    .filter((message) => message?.role === 'user' && isConversationMessage(message))
    .map((message) => extractText(message))
    .filter((text) => text.length > 0)
    .join('\n')
}

export function lastAssistantText(session) {
  const events = currentEvents(session)
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type === 'assistant/message') return extractText(events[index].data)
  }
  return ''
}

export function subagentTextOf(info) {
  try {
    return JSON.stringify(info ?? {})
  } catch {
    return ''
  }
}
