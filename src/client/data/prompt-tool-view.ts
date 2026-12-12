import { EMPTY_FIELDS, type Fields } from './prompt-tool-fields.ts'
import type { BridgeSettingsView } from '../../shared/bridge-contract.ts'

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

const readBoolean = (source: Record<string, unknown>, key: string, fallback: boolean): boolean => {
  const value = source[key]
  return typeof value === 'boolean' ? value : fallback
}

export function fieldsFromView(view: BridgeSettingsView): Fields {
  const base = readBoolean(asRecord(view.base), 'modulesEnabled', EMPTY_FIELDS.modulesEnabled)
  return { ...EMPTY_FIELDS, modulesEnabled: readBoolean(asRecord(view.value), 'modulesEnabled', base) }
}
