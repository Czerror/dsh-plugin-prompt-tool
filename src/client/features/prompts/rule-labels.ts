import type { PromptToolLocaleKey, PromptToolTranslate } from '../../locales.ts'
import { TRIGGERS_ZH } from '../../locales-triggers.ts'

const access = ['none', 'delegated', 'global'] as const
const switches = [true, false] as const
export const permissionOptions = {
  overview: switches, memory: access, evidence: access, append: switches, revise: switches,
  consolidate: switches, assist: switches, autoAssist: switches, learn: ['deny', 'candidate', 'allow'],
} as const

export function permissionLabel(t: PromptToolTranslate, value: typeof permissionOptions[keyof typeof permissionOptions][number]): string {
  return t(`activity.${value === true ? 'allow' : value === false ? 'deny' : value}`)
}

export function triggerLabel(t: PromptToolTranslate, name: string): string {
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
    const key = `triggers.option.${name}` as PromptToolLocaleKey
    return { value, label: field === 'waterfallPosition' ? triggerLabel(t, value) : Object.hasOwn(TRIGGERS_ZH, key) ? t(key) : value }
  })
}

export function hostCapabilityLabel(t: PromptToolTranslate, capability: unknown): string {
  if (typeof capability !== 'string') return t('triggers.label.capability')
  const key = `triggers.option.${capability}` as PromptToolLocaleKey
  return Object.hasOwn(TRIGGERS_ZH, key) ? t(key) : capability
}
