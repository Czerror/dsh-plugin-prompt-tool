import type { ModuleSummary } from '../../shared/bridge-contract.ts'
import type { InjectionPoint } from '../../shared/capabilities/module-configuration.ts'
import {
  MODULE_CAPABILITIES,
  engineGroupParamKeys,
  isModuleCapabilityDeclared,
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

export const VARIABLE_SECTIONS = ['variables', 'variablesEnabled', 'variableGroup'] as const
export const LAYER_ASSET_SECTIONS: Record<string, readonly string[]> = {
  variables: VARIABLE_SECTIONS,
  'custom-tools': ['customTools'],
}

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
  if (variables) layers.add('runtime-context')
  if (toolSettingsDeclared(module)) layers.add('tool-pipeline')
  return layers
}

export const isModuleSettingsCard = (card: LayerCard, toolsDeclared: boolean): boolean =>
  card.kind === 'param' || card.kind === 'capability' || card.kind === 'catalogCapability'
  || card.id === 'variables' && (card.kind === 'asset' || card.kind === 'add')
  || toolsDeclared && card.kind === 'asset' && card.id === 'custom-tools'

export function layerCards(
  modules: readonly ModuleSummary[] | undefined,
  layer: string,
  moduleId: string,
): LayerCard[] {
  const facts = moduleFactsOf(modules, moduleId)
  const cards: LayerCard[] = []
  const usesCatalog = moduleDeclares(modules, moduleId, 'capabilities') === true
  for (const { id, displayLayer } of MODULE_CAPABILITIES) {
    if (displayLayer !== layer) continue
    if (isModuleCapabilityDeclared(id, facts)) {
      if (engineGroupParamKeys(id).length) cards.push({ id, kind: 'param' })
      const catalog = facts?.declaredCapabilities?.includes(id)
      cards.push({ id, kind: catalog ? 'catalogCapability' : 'capability' })
    } else if (!usesCatalog) cards.push({ id, kind: 'missingCapability' })
  }
  const id = layer === 'runtime-context' ? 'variables' : layer === 'tool-pipeline' ? 'custom-tools' : undefined
  if (id) {
    const sections = LAYER_ASSET_SECTIONS[id]
    const undeclared = sections !== undefined && moduleDeclares(modules, moduleId, ...sections) === false
      && !(id === 'custom-tools' && customToolsSelected(facts))
    cards.push({ id, kind: undeclared ? 'add' : 'asset' })
  }
  return cards
}
