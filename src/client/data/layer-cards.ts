import type { ModuleSummary } from '../../shared/bridge-contract.ts'
import type { InjectionPoint } from '../../shared/capabilities/module-configuration.ts'
import {
  ENGINE_EDITOR_GROUP_MAP,
  MODULE_CAPABILITIES,
  engineGroupParamKeys,
  isModuleCapabilityDeclared,
  moduleCapability,
} from '../../shared/capabilities/module-configuration.ts'
import { moduleDeclares, moduleFactsOf } from './module-subject.ts'

type LayerCardKind = 'param' | 'capability' | 'catalogCapability' | 'missingCapability' | 'asset' | 'add'

interface LayerCard {
  id: string
  kind: LayerCardKind
}

export interface LayerCardView extends LayerCard {
  searchText: string
}

const LAYER_ASSET_IDS = ['variables', 'main-model', 'subagent-model', 'custom-tools'] as const

export const VARIABLE_SECTIONS = ['variables', 'variablesEnabled', 'variableGroup'] as const
export const LAYER_ASSET_SECTIONS: Record<string, readonly string[]> = {
  variables: VARIABLE_SECTIONS,
  'custom-tools': ['customTools'],
}

const isLayerAsset = (id: string): boolean => (LAYER_ASSET_IDS as readonly string[]).includes(id)

const customToolsSelected = (facts: ModuleSummary['facts']): boolean =>
  facts?.declaredCapabilities?.includes('tool-config-engine') === true

export const toolSettingsDeclared = (module: ModuleSummary): boolean =>
  module.declares?.includes('customTools') === true || customToolsSelected(module.facts)

export function moduleSettingsLayers(module: ModuleSummary): Set<InjectionPoint> {
  const layers = new Set<InjectionPoint>()
  for (const capability of MODULE_CAPABILITIES) {
    if (isModuleCapabilityDeclared(capability.id, module.facts)) layers.add(capability.displayLayer)
  }
  const variables = VARIABLE_SECTIONS.some(key => module.declares?.includes(key))
    || module.facts?.editable && (module.declares?.includes('rules') || isModuleCapabilityDeclared('module-variable-tools', module.facts))
  for (const group of ENGINE_EDITOR_GROUP_MAP) {
    if ((group.id === 'variables' && variables) || (group.id === 'custom-tools' && toolSettingsDeclared(module))) {
      layers.add(group.displayLayer)
    }
  }
  return layers
}

export const isModuleSettingsCard = (card: LayerCard, toolsDeclared: boolean): boolean =>
  card.kind === 'param' || card.kind === 'capability' || card.kind === 'catalogCapability'
  || card.id === 'variables' && (card.kind === 'asset' || card.kind === 'add')
  || toolsDeclared && card.kind === 'asset' && card.id === 'custom-tools'

function assetCandidates(layer: string, exclude: readonly string[]): string[] {
  return ENGINE_EDITOR_GROUP_MAP
    .filter((group) => group.displayLayer === layer
      && group.id !== 'subagent-model'
      && !exclude.includes(group.id)
      && isLayerAsset(group.id))
    .map((group) => group.id)
}

export function layerCards(
  modules: readonly ModuleSummary[] | undefined,
  layer: string,
  moduleId: string,
  exclude: readonly string[] = [],
): LayerCard[] {
  const facts = moduleFactsOf(modules, moduleId)
  const excluded = new Set(exclude)
  const cards: LayerCard[] = []
  for (const group of ENGINE_EDITOR_GROUP_MAP) {
    if (group.displayLayer !== layer || excluded.has(group.id) || isLayerAsset(group.id)) continue
    if (engineGroupParamKeys(group.id).length === 0) continue
    if (moduleCapability(group.id) !== undefined && !isModuleCapabilityDeclared(group.id, facts)) continue
    cards.push({ id: group.id, kind: 'param' })
  }
  const usesCatalog = moduleDeclares(modules, moduleId, 'capabilities') === true
  for (const { id, displayLayer, moduleKeys } of MODULE_CAPABILITIES) {
    if (displayLayer !== layer || excluded.has(id)) continue
    if (isModuleCapabilityDeclared(id, facts)) {
      const catalog = moduleKeys.some(key => facts?.declaredCapabilities?.includes(key))
      cards.push({ id, kind: catalog ? 'catalogCapability' : 'capability' })
    } else if (!usesCatalog) cards.push({ id, kind: 'missingCapability' })
  }
  for (const id of assetCandidates(layer, exclude)) {
    const sections = LAYER_ASSET_SECTIONS[id]
    const undeclared = sections !== undefined && moduleDeclares(modules, moduleId, ...sections) === false
      && !(id === 'custom-tools' && customToolsSelected(facts))
    cards.push({ id, kind: undeclared ? 'add' : 'asset' })
  }
  return cards
}
