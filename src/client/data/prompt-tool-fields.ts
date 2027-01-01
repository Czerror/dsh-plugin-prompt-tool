import { ENGINE_PARAM_KEYS, type EngineParamKey } from '../../shared/capabilities/setting-definitions.ts'
import type { EngineMeta } from '../prompt-tool-types.ts'

export type SharedParamKey = EngineParamKey
export const SHARED_PARAM_KEYS = ENGINE_PARAM_KEYS

const META_LIST_KEYS = [
  'layers', 'strategies', 'positions', 'dedupes', 'promotions',
  'audienceModes', 'modelScopes', 'roles', 'mergeModes', 'fills', 'subjects',
] as const satisfies readonly MetaListKey[]

type MetaListKey = { [K in keyof EngineMeta]-?: NonNullable<EngineMeta[K]> extends string[] ? K : never }[keyof EngineMeta]

const emptyLists = <K extends MetaListKey>(keys: readonly K[]): Record<K, string[]> =>
  Object.fromEntries(keys.map((key): [K, string[]] => [key, []])) as Record<K, string[]>

export const EMPTY_META: EngineMeta = {
  ruleEditor: { predicates: [], actions: [], composites: [], waterfallPositions: [] },
  injectionLayers: [],
  ...emptyLists(META_LIST_KEYS),
  layerContracts: {},
  layerFieldPolicies: {},
}
