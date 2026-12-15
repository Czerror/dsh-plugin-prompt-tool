import type { MenuSelectOption } from '../../ui/MenuSelect.tsx'
import type { PromptToolTranslate } from '../../locales.ts'
import type { ModelReasoningView } from '../../../shared/bridge-contract.ts'
import { modelChoiceValue } from '../../data/model-choice.ts'

export { modelChoiceValue }

interface ModelSelection {
  provider: string
  model: string
}

export function parseModelChoice(value: string): ModelSelection | undefined {
  if (value.length === 0) return undefined
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed) || parsed.length !== 2
      || typeof parsed[0] !== 'string' || parsed[0].length === 0
      || typeof parsed[1] !== 'string' || parsed[1].length === 0) return undefined
    return { provider: parsed[0], model: parsed[1] }
  } catch {
    return undefined
  }
}

export function buildModelOptions(
  catalog: Record<string, readonly string[]>,
  extras: readonly ModelSelection[] = [],
): MenuSelectOption[] {
  const options: MenuSelectOption[] = []
  const seen = new Set<string>()
  const add = (provider: string, model: string): void => {
    if (provider.length === 0 || model.length === 0) return
    const value = modelChoiceValue(provider, model)
    if (seen.has(value)) return
    seen.add(value)
    options.push({ value, label: model, group: provider })
  }

  for (const [provider, models] of Object.entries(catalog)) {
    if (!Array.isArray(models)) continue
    for (const model of models) {
      if (typeof model === 'string') add(provider, model)
    }
  }
  for (const selection of extras) add(selection.provider, selection.model)
  return options
}

export function buildEffortOptions(view: ModelReasoningView | undefined, current: string, t: PromptToolTranslate): MenuSelectOption[] {
  const known = view?.known === true
  const declared = known && Array.isArray(view.efforts) ? view.efforts : []
  const options: MenuSelectOption[] = []
  const seen = new Set<string>()
  for (const effort of declared) {
    if (typeof effort?.id !== 'string' || effort.id.length === 0 || seen.has(effort.id)) continue
    seen.add(effort.id)
    const label = typeof effort.name === 'string' && effort.name.length > 0 ? effort.name : effort.id
    options.push({ value: effort.id, label })
  }
  if (current.length > 0 && !seen.has(current)) {
    options.push({ value: current, label: t('model.undeclaredEffort', { current }) })
  }
  if (options.length > 0 && current.length === 0 && !options.some((option) => option.value === '')) {
    options.unshift({ value: '', label: t('model.defaultEffort') })
  }
  return options
}
