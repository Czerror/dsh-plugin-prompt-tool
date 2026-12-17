import z from '@deepseek-ai/schemastery'
import { ENGINE_PARAM_KEYS, LEGACY_PARAMETER_NAMES } from './shared/capabilities/setting-definitions.ts'

export const PARAM_KEYS: ReadonlySet<string> = new Set([...ENGINE_PARAM_KEYS, ...LEGACY_PARAMETER_NAMES.keys(), 'promptConfigs'])

export const Config = z.object({})
