export function optionalBoolean(value, field, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw new TypeError(`predicates: ${field} must be a boolean`)
  return value
}

export function keyList(value, field) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new TypeError(`predicates: ${field} must be an array of strings when present`)
  }
  return value.map((item) => item.trim()).filter((item) => item.length > 0)
}

export function nameList(value, field) {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.length === 0)) {
    throw new TypeError(`predicates: ${field} must be an array of non-empty strings`)
  }
  return [...new Set(value)]
}

export function boundOf(value, field) {
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`predicates: count ${field} must be an integer >= 0`)
  }
  return value
}
