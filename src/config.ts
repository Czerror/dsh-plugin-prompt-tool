import z from '@deepseek-ai/schemastery'
import type { Volatile } from '@deepseek-ai/cordis'

import { PROMPT_TOOL_NS } from './shared/namespace.ts'

export const NS = PROMPT_TOOL_NS

export { PARAM_KEYS } from './shared/param-keys.ts'

export interface Config {
  modulesEnabled: Volatile<boolean | undefined>
}

export const Config = z.object({
  modulesEnabled: z.boolean().volatile(),
})

export { readModulesEnabled } from './shared/module-settings.ts'

export interface PromptSettings {
  modelsAvailable: boolean
  modulesEnabled: boolean
}

export type RuntimeOptions = Omit<PromptSettings, 'modelsAvailable'>
