import { INJECTION_POINT_ORDER } from '../shared/engine-capabilities.ts'
import { ENGINE_PARAM_DEFINITIONS, ENGINE_PARAM_KEYS, type EngineParamKey } from '../shared/engine-params.ts'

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

export function engineParamPath(key: string): [string, string, string] {
  if (!Object.prototype.hasOwnProperty.call(ENGINE_PARAM_LAYERS, key)) throw new Error(`未知引擎参数：${key}`)
  return ['layerSettings', ENGINE_PARAM_LAYERS[key as EngineParamKey], key]
}

export function readLayerSettings(value: unknown): Record<string, unknown> {
  const invalid = (message: string): never => { throw new ModuleLayerSettingsError(message) }
  if (value === undefined) return {}
  if (!isRecord(value)) return invalid('layerSettings 必须是对象')
  const params: Record<string, unknown> = {}
  for (const [layer, settings] of Object.entries(value)) {
    if (!(INJECTION_POINT_ORDER as readonly string[]).includes(layer)) invalid(`未知插入点：layerSettings.${layer}`)
    if (!isRecord(settings)) return invalid(`layerSettings.${layer} 必须是对象`)
    for (const [key, entry] of Object.entries(settings)) {
      if (!Object.prototype.hasOwnProperty.call(ENGINE_PARAM_LAYERS, key)) continue
      const expected = ENGINE_PARAM_LAYERS[key as EngineParamKey]
      if (expected !== layer) invalid(`${key} 必须位于 layerSettings.${expected}`)
      if (entry === null || entry === undefined) continue
      params[key] = entry
    }
  }
  return params
}

export function readModuleLayerSettings(source: unknown): Record<string, unknown> {
  if (!isRecord(source)) throw new ModuleLayerSettingsError('module.yml 必须是对象')
  return readLayerSettings(source.layerSettings)
}
