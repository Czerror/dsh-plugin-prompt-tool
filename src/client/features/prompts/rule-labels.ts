import type { PromptToolLocaleKey, PromptToolTranslate } from '../../locales.ts'
import { TRIGGERS_ZH } from '../../locales-triggers.ts'

export function triggerLabel(t: PromptToolTranslate, name: string): string {
  const key = `triggers.label.${name}` as PromptToolLocaleKey
  return Object.hasOwn(TRIGGERS_ZH, key) ? t(key) : name
}

const FIELD_OPTIONS: Record<string, Record<string, readonly string[]>> = {
  'tool-gate': { decision: ['allow', 'deny', 'ask'] },
  'tool-result': { action: ['accept', 'replace', 'block', 'edit-text'] },
  'stream-output': { mode: ['pass', 'replace'] },
  'inbox-prepend': { target: ['next-turn', 'next-step'] },
  count: { per: ['session', 'turn'], of: ['tool-call', 'tool-result', 'assistant-message', 'assistant-chars', 'user-message', 'turn'] },
  text: { logic: ['any', 'all', 'not', 'notAny'], mode: ['scan', 'prefix'], wordBoundary: ['ascii-token', 'unicode'] },
  anchor: { subject: ['userMessage', 'assistantReasoning', 'assistantText', 'toolResult'], logic: ['any', 'all', 'not', 'notAny'], mode: ['scan', 'prefix'], wordBoundary: ['ascii-token', 'unicode'] },
  variable: { op: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'present', 'absent'], scope: ['effective', 'module', 'global'] },
  source: { match: ['exact', 'prefix'] },
  phase: { promoteOn: ['tool-call', 'assistant-message', 'either'] },
}

export function ruleFieldOptions(t: PromptToolTranslate, kind: string, field: string): { value: string; label: string }[] | undefined {
  const values = field === 'waterfallPosition' ? ['default', 'outermost'] : FIELD_OPTIONS[kind]?.[field]
  return values?.map(value => ({ value, label: field === 'waterfallPosition' ? triggerLabel(t, value)
    : t(`triggers.option.${kind === 'count' && field === 'of' && value === 'turn' ? 'turn-count' : value}` as PromptToolLocaleKey) }))
}

export function hostCapabilityLabel(t: PromptToolTranslate, capability: unknown): string {
  if (typeof capability !== 'string') return t('triggers.label.capability')
  const key = `triggers.option.${capability}` as PromptToolLocaleKey
  return Object.hasOwn(TRIGGERS_ZH, key) ? t(key) : capability
}
