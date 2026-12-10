import { EMPTY_FIELDS, SHARED_PARAM_KEYS, type Fields, type SharedParamKey } from './prompt-tool-fields.ts'

const SETTINGS_SNAPSHOT_KEYS = [
  'modulesEnabled',
] as const
export type SwitchSnapshot = Pick<Fields, SharedParamKey | typeof SETTINGS_SNAPSHOT_KEYS[number]>

export function snapshotSwitches(fields: Fields): SwitchSnapshot {
  return structuredClone(Object.fromEntries([...SHARED_PARAM_KEYS, ...SETTINGS_SNAPSHOT_KEYS]
    .map((key) => [key, fields[key]]))) as SwitchSnapshot
}

export const EMPTY_SWITCHES = snapshotSwitches(EMPTY_FIELDS)

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export const deepEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) return true
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, index) => deepEqual(item, b[index]))
  }
  if (isPlainRecord(a) || isPlainRecord(b)) {
    if (!isPlainRecord(a) || !isPlainRecord(b)) return false
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    for (const key of keys) if (!deepEqual(a[key], b[key])) return false
    return true
  }
  return false
}

export const switchesEqual = (a: SwitchSnapshot, b: SwitchSnapshot): boolean => deepEqual(a, b)

export const shouldReloadAfterModuleSave = (
  savedDraftVersion: number,
  currentDraftVersion: number,
  otherDraftsClean: boolean,
): boolean => savedDraftVersion === currentDraftVersion && otherDraftsClean
