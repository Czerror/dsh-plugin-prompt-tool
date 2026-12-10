const MODULE_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/

export function isModuleId(value: unknown): value is string {
  return typeof value === 'string' && MODULE_ID_PATTERN.test(value)
}
