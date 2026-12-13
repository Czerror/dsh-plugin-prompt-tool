import type { ConditionInput, ObservedSession } from './compile/condition-tree.ts'
import { record } from './registry/definitions.ts'
import { currentEvents } from './history.mjs'
import { extractText } from './shared.ts'

export function subjectTextOf(subject: string | undefined, payload: ConditionInput) {
  if (payload === undefined || payload === null) return ''
  const field = subject === undefined ? undefined : SUBJECT_FIELDS[subject]
  return field !== undefined && typeof payload[field] === 'string' ? payload[field] : ''
}

export const SUBJECT_FIELDS: Record<string, string> = {
  toolArgs: 'argsText',
  toolResult: 'resultText',
  userMessage: 'userText',
  assistantText: 'assistantText',
  subagentInfo: 'subagentText',
}

export function toolArgsText(args: unknown) {
  if (typeof args === 'string') return args
  try {
    return JSON.stringify(args ?? {})
  } catch {
    return ''
  }
}

export function isConversationMessage(message: unknown) {
  if (message === null || typeof message !== 'object') return false
  if (!('source' in message) || !record(message.source)) return true
  return message.source.plugin === undefined && (message.source.kind === undefined || message.source.kind === 'user')
}

export function userMessagesText(messages: unknown) {
  if (!Array.isArray(messages)) return ''
  return messages
    .filter((message) => message?.role === 'user' && isConversationMessage(message))
    .map((message) => extractText(message))
    .filter((text) => text.length > 0)
    .join('\n')
}

export function lastAssistantText(session?: ObservedSession) {
  const events = currentEvents(session)
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type === 'assistant/message') return extractText(events[index]!.data)
  }
  return ''
}

export function subagentTextOf(info: unknown) {
  try {
    return JSON.stringify(info ?? {})
  } catch {
    return ''
  }
}
