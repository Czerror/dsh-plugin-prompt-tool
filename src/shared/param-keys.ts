import { ENGINE_PARAM_KEYS } from './engine-params.ts'

const EXTRA_PARAM_KEYS = [
  'promptConfigs',
] as const

export const PARAM_KEYS: ReadonlySet<string> = new Set([...ENGINE_PARAM_KEYS, ...EXTRA_PARAM_KEYS])
