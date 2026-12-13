import { ENGINE_PARAM_KEYS, LEGACY_PARAMETER_NAMES } from './engine-params.ts'

const EXTRA_PARAM_KEYS = [
  'promptConfigs',
] as const

export const PARAM_KEYS: ReadonlySet<string> = new Set([...ENGINE_PARAM_KEYS, ...LEGACY_PARAMETER_NAMES.keys(), ...EXTRA_PARAM_KEYS])
