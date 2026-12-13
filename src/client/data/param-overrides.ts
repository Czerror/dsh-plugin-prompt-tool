import { ENGINE_PARAM_DEFINITIONS, engineParamList, type EngineParams } from '../../shared/capabilities/setting-definitions.ts'
import { SHARED_PARAM_KEYS, type SharedParamKey } from './prompt-tool-fields.ts'
import { deepEqual } from './dirty-state.ts'

export type ParamSnapshot = {
  [K in SharedParamKey]-?: NonNullable<EngineParams[K]> extends string | string[] ? string : NonNullable<EngineParams[K]>
}

export const EMPTY_PARAMS: ParamSnapshot = Object.fromEntries(
  SHARED_PARAM_KEYS.map((key) => [key, ENGINE_PARAM_DEFINITIONS[key].defaultValue]),
) as ParamSnapshot

export const paramSnapshot = (patch: Partial<ParamSnapshot>): ParamSnapshot => ({ ...EMPTY_PARAMS, ...patch })

export function readParamOverridesPatch(source: Record<string, unknown>): Partial<ParamSnapshot> {
  const patch: Record<string, unknown> = {}
  for (const key of SHARED_PARAM_KEYS) {
    const value = source[key]
    const definition = ENGINE_PARAM_DEFINITIONS[key]
    if (value === undefined || value === null) continue
    switch (definition.kind) {
      case 'boolean':
        if (typeof value === 'boolean') patch[key] = value
        break
      case 'number': {
        const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : undefined
        if (number !== undefined && definition.check(number) === undefined) {
          patch[key] = typeof definition.defaultValue === 'string' ? String(number) : number
        }
        break
      }
      case 'string':
        if (typeof value === 'string') patch[key] = value
        break
      case 'string-list':
        if (typeof value === 'string' || Array.isArray(value)) patch[key] = engineParamList(value).join(', ')
        break
    }
  }
  return patch as Partial<ParamSnapshot>
}

function serializedParam(key: SharedParamKey, value: unknown): unknown {
  switch (ENGINE_PARAM_DEFINITIONS[key].kind) {
    case 'string-list': return engineParamList(value)
    default: return value
  }
}

export function buildParamOverrides(fields: ParamSnapshot, baseline: ParamSnapshot): Record<string, unknown> {
  const overrides: Record<string, unknown> = {}
  for (const key of SHARED_PARAM_KEYS) {
    const value = serializedParam(key, fields[key])
    if (!deepEqual(value, serializedParam(key, baseline[key]))) overrides[key] = value ?? ''
  }
  return overrides
}
