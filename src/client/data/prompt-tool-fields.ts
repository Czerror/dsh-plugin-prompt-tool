import { ENGINE_PARAM_DEFINITIONS, ENGINE_PARAM_KEYS, type EngineParamKey, type EngineParams } from '../../shared/engine-params.ts'
import { INJECTION_POINT_ORDER } from '../../shared/engine-capabilities.ts'
import type { EngineMeta, PromptConfigDraft } from '../prompt-tool-types.ts'

export interface HostDefaultModel {
  provider?: string
  model?: string
  reasoningEffort?: string
}

export type SharedParamKey = EngineParamKey
export const SHARED_PARAM_KEYS = ENGINE_PARAM_KEYS

type EngineParamDrafts = {
  [K in SharedParamKey]-?: NonNullable<EngineParams[K]> extends string | string[] ? string : NonNullable<EngineParams[K]>
}

export interface Fields extends EngineParamDrafts {
  promptText: string
  promptPath: string
  agentsText: string
  agentsPath: string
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
  layerContracts: {} as EngineMeta['layerContracts'],
  layerFieldPolicies: {},
  layerLabels: {},
}
export const EMPTY_FIELDS: Fields = {
  ...Object.fromEntries(SHARED_PARAM_KEYS.map((key) => [key, ENGINE_PARAM_DEFINITIONS[key].defaultValue])) as Pick<Fields, SharedParamKey>,
  promptText: '',
  promptPath: '',
  agentsText: '',
  agentsPath: '',
  modulesEnabled: true,
  instructionCards: [],
}
type MissingEngineParamKeys = Exclude<SharedParamKey, keyof Fields>
const _assertEngineParamsInFields: MissingEngineParamKeys extends never ? true : false = true
