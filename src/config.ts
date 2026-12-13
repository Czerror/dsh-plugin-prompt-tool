import z from '@deepseek-ai/schemastery'
import type { Volatile } from '@deepseek-ai/cordis'

import { PROMPT_TOOL_NS } from './shared/namespace.ts'
import { ENGINE_PARAM_KEYS, LEGACY_PARAMETER_NAMES } from './shared/capabilities/setting-definitions.ts'

export const NS = PROMPT_TOOL_NS

export const PARAM_KEYS: ReadonlySet<string> = new Set([...ENGINE_PARAM_KEYS, ...LEGACY_PARAMETER_NAMES.keys(), 'promptConfigs'])

export interface Config {
  modulesEnabled: Volatile<boolean | undefined>
}

export const Config = z.object({
  modulesEnabled: z.boolean().volatile(),
})

export { readModulesEnabled } from './shared/module-settings.ts'
