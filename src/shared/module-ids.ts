const MODULE_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/
export const MAX_MODULE_ID_LENGTH = 128

export function isModuleId(value: unknown): value is string {
  return typeof value === 'string' && MODULE_ID_PATTERN.test(value)
}

export function isWorkbenchModuleId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_MODULE_ID_LENGTH && isModuleId(value)
}

export function suffixedModuleId(id: string, suffix: string): string {
  return id.slice(0, MAX_MODULE_ID_LENGTH - suffix.length) + suffix
}
