export function optionalBoolean<T extends boolean | undefined>(value: unknown, field: string, fallback: T): boolean | T {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw new TypeError(`predicates: ${field} must be a boolean`)
  return value
}

export function keyList(value: unknown, field: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new TypeError(`predicates: ${field} must be an array of strings when present`)
  }
  return value.map((item) => item.trim()).filter((item) => item.length > 0)
}

export function nameList(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.length === 0)) {
    throw new TypeError(`predicates: ${field} must be an array of non-empty strings`)
  }
  return [...new Set(value)]
}

export function boundOf(value: unknown, field: string) {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`predicates: count ${field} must be an integer >= 0`)
  }
  return value
}
