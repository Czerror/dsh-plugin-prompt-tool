import type { BridgeSettingsView } from '../../shared/bridge-contract.ts'
import { ENGINE_PARAM_KEYS, type EngineParamKey } from '../../shared/capabilities/setting-definitions.ts'
import { INJECTION_POINT_ORDER } from '../../shared/capabilities/module-configuration.ts'
import type { EngineMeta, PromptConfigDraft } from '../prompt-tool-types.ts'

export interface HostDefaultModel {
  provider?: string
  model?: string
  reasoningEffort?: string
}

export type SharedParamKey = EngineParamKey
export const SHARED_PARAM_KEYS = ENGINE_PARAM_KEYS

export interface Fields {
  modulesEnabled: boolean
  instructionCards: PromptConfigDraft[]
}

const META_LIST_KEYS = [
  'layers', 'strategies', 'slotKinds', 'positions', 'dedupes', 'promotions',
  'audienceModes', 'modelScopes', 'roles', 'mergeModes', 'fills', 'subjects',
] as const satisfies readonly MetaListKey[]

type MetaListKey = { [K in keyof EngineMeta]-?: NonNullable<EngineMeta[K]> extends string[] ? K : never }[keyof EngineMeta]

const emptyLists = <K extends MetaListKey>(keys: readonly K[]): Record<K, string[]> =>
  Object.fromEntries(keys.map((key): [K, string[]] => [key, []])) as Record<K, string[]>

export const EMPTY_META: EngineMeta = {
  layerOrder: INJECTION_POINT_ORDER,
  injectionLayers: [],
  ...emptyLists(META_LIST_KEYS),
  editorGroups: [],
  layerContracts: {},
  layerFieldPolicies: {},
  layerLabels: {},
}
export const EMPTY_FIELDS: Fields = {
  modulesEnabled: true,
  instructionCards: [],
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

const readBoolean = (source: Record<string, unknown>, key: string, fallback: boolean): boolean => {
  const value = source[key]
  return typeof value === 'boolean' ? value : fallback
}

export function fieldsFromView(view: Pick<BridgeSettingsView, 'base' | 'value'>): Fields {
  const base = readBoolean(asRecord(view.base), 'modulesEnabled', EMPTY_FIELDS.modulesEnabled)
  return { ...EMPTY_FIELDS, modulesEnabled: readBoolean(asRecord(view.value), 'modulesEnabled', base) }
}
