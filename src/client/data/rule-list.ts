import type { ModuleSummary } from '../../shared/bridge-contract.ts'
import type { InjectionPoint } from '../../shared/capabilities/module-configuration.ts'
import { configIdentityKey, type ModuleConfigOrderEntry } from '../../shared/module-config-order.ts'
import type { RuleDefinition } from '../../shared/rules.ts'
import { isModuleSettingsCard, moduleSettingsLayers, toolSettingsDeclared, type LayerCardView } from './layer-cards.ts'
import { writableModuleTargets } from './module-subject.ts'
import { configPositionKey } from './prompt-config-order.ts'
import { hasRuleFields, type RuleEntry } from './rule-drafts.ts'
import { ruleFacts } from './rule-facts.ts'
import type { ModuleRuleEditor } from './use-rule-editor.ts'

export function ruleModules(modules: readonly ModuleSummary[] = []) {
  const counts = new Map<string, number>()
  for (const { name, id } of modules) counts.set(name || id, (counts.get(name || id) ?? 0) + 1)
  const moduleNames = new Map(modules.map(({ name, id }) =>
    [id, name && name !== id && counts.get(name)! > 1 ? `${name} · ${id}` : name || id]))
  const enabledModules = modules.filter(module => module.enabled === true)
  const enabledIds = new Set(enabledModules.map(module => module.id))
  return {
    moduleNames, enabledModules, enabledIds,
    enabledModuleKey: [...enabledIds].join('\u0000'),
    writableIds: new Set(modules.filter(module => module.facts?.editable).map(module => module.id)),
    ruleIds: modules.filter(module => module.declares?.includes('rules') !== false).map(module => module.id),
    targets: writableModuleTargets(modules).sort((a, b) => a.id.localeCompare(b.id)),
  }
}

export interface RuleRow extends ModuleRuleEditor {
  key: string
  identity: string
  entry: RuleEntry
  unsaved: boolean
}

export function ruleRows(owners: readonly ModuleRuleEditor[], showList: boolean, pinnedModule?: string, selection?: readonly [string, string]) {
  const rows = new Map<string, RuleRow>()
  const ruleNames = new Map<string, Map<string, number>>()
  const detail = !showList && selection
    ? owners.find(owner => owner.moduleId === selection[0])?.draft.entries.find(entry => entry.key === selection[1] && !entry.deleted)
    : undefined
  const detailName = detail && (detail.value.name || detail.value.id)
  for (const owner of owners) {
    const { moduleId, draft } = owner
    const saved = showList ? new Map(draft.saved.map(rule => [rule.id, rule.enabled !== false])) : undefined
    for (const entry of draft.entries) {
      if (entry.deleted || moduleId === pinnedModule && entry.key !== selection?.[1]) continue
      const name = entry.value.name || entry.value.id
      if (detail && name !== detailName) continue
      const sources = ruleNames.get(name)
      if (!sources) ruleNames.set(name, new Map([[moduleId, 1]]))
      else sources.set(moduleId, (sources.get(moduleId) ?? 0) + 1)
      if (detail && entry !== detail) continue
      const key = configIdentityKey({ moduleId, configId: entry.key })
      const identity = configIdentityKey({ moduleId, configId: entry.previousId ?? entry.value.id })
      const unsaved = saved !== undefined && (entry.previousId === null
        || saved.get(entry.previousId) !== (entry.value.enabled !== false) || hasRuleFields(draft, entry.key))
      rows.set(key, { ...owner, key, identity, entry, unsaved })
    }
  }
  return { rows, ruleNames }
}

const searchText = new WeakMap<RuleDefinition, string>()
const activation = new WeakMap<RuleDefinition, boolean>()

function searchableRule(rule: RuleDefinition): string {
  let text = searchText.get(rule)
  if (text === undefined) {
    text = JSON.stringify(rule).toLowerCase()
    searchText.set(rule, text)
  }
  return text
}

function hasActivation(rule: RuleDefinition): boolean {
  let active = activation.get(rule)
  if (active === undefined) {
    active = ruleFacts(rule).contextActivation
    activation.set(rule, active)
  }
  return active
}

interface RuleFilter {
  query: string
  view: string
  layerCards?: (layer: string, moduleId: string) => readonly LayerCardView[]
}

export function filterRuleRows(rows: ReadonlyMap<string, RuleRow>, { query, view, layerCards }: RuleFilter, scope?: ReadonlySet<string>) {
  const layerMatches = new Map<string, boolean>()
  const matchesLayer = (moduleId: string, layer: InjectionPoint): boolean => {
    const key = `${moduleId}:${layer}`
    let result = layerMatches.get(key)
    if (result === undefined) {
      result = layerCards?.(layer, moduleId).some(card => card.searchText.includes(query)) ?? false
      layerMatches.set(key, result)
    }
    return result
  }
  const visible: RuleRow[] = []
  for (const row of rows.values()) {
    const { moduleId, entry: { value } } = row
    if (scope && !scope.has(moduleId)) continue
    if (view !== 'all' && value.layer !== view && !(view === 'context-activation' && hasActivation(value))) continue
    if (!query || moduleId.toLowerCase().includes(query) || searchableRule(value).includes(query)
      || value.layer !== undefined && matchesLayer(moduleId, value.layer)) visible.push(row)
  }
  return visible
}

export function ruleModuleSettings(modules: ReturnType<typeof ruleModules>, owners: readonly ModuleRuleEditor[],
  { query, view, layerCards }: RuleFilter, moduleFilter?: string) {
  const drafts = new Map(owners.map(owner => [owner.moduleId, owner.draft]))
  return modules.enabledModules.flatMap(module => {
    if (moduleFilter && module.id !== moduleFilter) return []
    if (module.broken !== undefined || module.renderable === false) return []
    const draft = drafts.get(module.id)
    if (module.declares?.includes('rules') !== false && (!draft?.loaded || draft.error || draft.publicationPending)) return []
    const layers = new Set(draft?.entries.filter(entry => !entry.deleted).map(entry => entry.value.layer))
    const missing = [...moduleSettingsLayers(module)].filter(layer => !layers.has(layer) && (view === 'all' || view === layer))
    if (missing.length === 0) return []
    const name = `${module.name ?? ''} ${module.id}`.toLowerCase()
    const visible = missing.filter(layer => !query || name.includes(query)
      || layerCards?.(layer, module.id).some(card => card.kind !== 'param'
        && isModuleSettingsCard(card, toolSettingsDeclared(module)) && card.searchText.includes(query)))
    return visible.length === 0 ? [] : [{ moduleId: module.id, name: modules.moduleNames.get(module.id), layers: visible }]
  })
}

interface RuleOrder {
  index: number
  entry: ModuleConfigOrderEntry
  previous?: ModuleConfigOrderEntry
  next?: ModuleConfigOrderEntry
}

export function orderRuleRows(visible: readonly RuleRow[], diagnostic: RuleRow | undefined, order: readonly ModuleConfigOrderEntry[] = []) {
  const entries = [...visible]
  if (diagnostic && !entries.includes(diagnostic)) entries.push(diagnostic)
  const orderByIdentity = new Map<string, RuleOrder>()
  if (order.length) {
    const visibleIds = new Set(visible.map(row => row.identity))
    const last = new Map<string, RuleOrder>()
    for (const [index, entry] of order.entries()) {
      const identity = configIdentityKey(entry)
      const item: RuleOrder = { entry, index }
      orderByIdentity.set(identity, item)
      if (!visibleIds.has(identity)) continue
      const position = configPositionKey(entry)
      const previous = last.get(position)
      if (previous) {
        previous.next = entry
        item.previous = previous.entry
      }
      last.set(position, item)
    }
    const rank = (row: RuleRow) => orderByIdentity.get(row.identity)?.index ?? order.length
    entries.sort((a, b) => rank(a) - rank(b))
  }
  return { entries, orderByIdentity }
}
