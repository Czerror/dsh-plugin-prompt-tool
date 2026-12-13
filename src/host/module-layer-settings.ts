import { INJECTION_POINT_ORDER } from '../shared/capabilities/module-configuration.ts'
import { ENGINE_PARAM_DEFINITIONS, ENGINE_PARAM_KEYS, LEGACY_PARAMETER_NAMES, parameterName, type EngineParamKey } from '../shared/capabilities/setting-definitions.ts'

export const ENGINE_PARAM_LAYERS = Object.fromEntries(ENGINE_PARAM_KEYS.map((key) => {
  return [key, ENGINE_PARAM_DEFINITIONS[key].storageLayer]
})) as Record<EngineParamKey, string>

export class ModuleLayerSettingsError extends Error {
  readonly code = 'module-layer-settings-invalid'
  constructor(message: string) {
    super(`module-layer-settings-invalid: ${message}`)
    this.name = 'ModuleLayerSettingsError'
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

const originalNames = new Map(Array.from(LEGACY_PARAMETER_NAMES, ([old, name]) => [name, old]))

export function engineParamPath(key: string, settings?: unknown): [string, string, string] {
  const name = parameterName(key)
  if (!name) throw new ModuleLayerSettingsError(`未知引擎参数：${key}`)
  const layer = ENGINE_PARAM_LAYERS[name]
  const old = originalNames.get(name)
  const entries = isRecord(settings) ? settings[layer] : undefined
  return ['layerSettings', layer, old && isRecord(entries) && Object.hasOwn(entries, old) ? old : name]
}

export function assertUniqueSettings(params: Record<string, unknown>): void {
  for (const [alias, name] of LEGACY_PARAMETER_NAMES) {
    if (Object.hasOwn(params, alias) && Object.hasOwn(params, name)) {
      throw new ModuleLayerSettingsError(`${name} 与旧名 ${alias} 不能同时使用`)
    }
  }
}

export function readLayerSettings(value: unknown): Record<string, unknown> {
  const invalid = (message: string): never => { throw new ModuleLayerSettingsError(message) }
  if (value === undefined) return {}
  if (!isRecord(value)) return invalid('layerSettings 必须是对象')
  const params: Record<string, unknown> = {}
  for (const [layer, settings] of Object.entries(value)) {
    if (!(INJECTION_POINT_ORDER as readonly string[]).includes(layer)) invalid(`未知插入点：layerSettings.${layer}`)
    if (!isRecord(settings)) return invalid(`layerSettings.${layer} 必须是对象`)
    assertUniqueSettings(settings)
    for (const [key, entry] of Object.entries(settings)) {
      const name = parameterName(key)
      if (!name) continue
      const expected = ENGINE_PARAM_LAYERS[name]
      if (expected !== layer) invalid(`${key} 必须位于 layerSettings.${expected}`)
      if (entry === null || entry === undefined) continue
      params[name] = entry
    }
  }
  return params
}

export function readModuleLayerSettings(source: unknown): Record<string, unknown> {
  if (!isRecord(source)) throw new ModuleLayerSettingsError('module.yml 必须是对象')
  return readLayerSettings(source.layerSettings)
}
