import { SOUL_READ_LEVELS as access } from '../../../shared/rules.ts'
import type { PromptToolLocaleKey, PromptToolTranslate } from '../../locales.ts'
import { TRIGGERS_ZH } from '../../locales-triggers.ts'

const switches = [true, false] as const
export const permissionOptions = {
  overview: switches, memory: access, evidence: access, append: switches, revise: switches,
  consolidate: switches, assist: switches, learn: ['deny', 'candidate', 'allow'],
} as const

export function permissionLabel(t: PromptToolTranslate, value: typeof permissionOptions[keyof typeof permissionOptions][number]): string {
  return t(`activity.${value === true ? 'allow' : value === false ? 'deny' : value}`)
}

export function triggerLabel(t: PromptToolTranslate, name: string, kind?: 'condition' | 'action'): string {
  if (kind === 'action' && name === 'activity') return t('activity.write')
  const key = `triggers.label.${name}` as PromptToolLocaleKey
  return Object.hasOwn(TRIGGERS_ZH, key) ? t(key) : name
}

export function ruleFieldOptions(t: PromptToolTranslate, kind: string, field: string, options?: Record<string, string[]>): { value: string; label: string }[] | undefined {
  const values = field === 'waterfallPosition' ? ['default', 'outermost'] : options?.[field]
  return values?.map(value => {
    if (kind === 'activity' && field !== 'op') {
      const key = `activity.${field === 'match' && value === 'none' ? 'noMatch' : value}` as PromptToolLocaleKey
      return { value, label: Object.hasOwn(TRIGGERS_ZH, key) ? t(key) : value }
    }
    if (kind === 'phase' && field === 'promoteOn' && (value === 'tool-call' || value === 'assistant-message' || value === 'either')) {
      return { value, label: t(`param.option.${value}`) }
    }
    const name = kind === 'count' && field === 'of' && value === 'turn' ? 'turn-count'
      : kind === 'variable' && field === 'scope' && value === 'session' ? 'session-variable' : value
    return { value, label: field === 'waterfallPosition' ? triggerLabel(t, value) : triggerOptionLabel(t, name) }
  })
}

export function triggerOptionLabel(t: PromptToolTranslate, name: string): string {
  const key = `triggers.option.${name}` as PromptToolLocaleKey
  return Object.hasOwn(TRIGGERS_ZH, key) ? t(key) : name
}

export function hostCapabilityLabel(t: PromptToolTranslate, capability: unknown): string {
  return typeof capability === 'string' ? triggerOptionLabel(t, capability) : t('triggers.label.capability')
}
