import { booleanOption, requiredInt, requiredText, validateConfig } from './shared.mjs'

const format = (template, plugin, field) =>
  String(template).replaceAll('{plugin}', plugin).replaceAll('{field}', field)

const resolveDefault = (fallback) => (typeof fallback === 'function' ? fallback() : fallback)

const makeField = (spec) => {
  if (spec === null || typeof spec !== 'object' || typeof spec.parse !== 'function') {
    throw new TypeError('fields: a field must be produced by bool()/int()/text()/stringList()/enumOf()')
  }
  return spec
}

export function bool({ default: fallback = false, message } = {}) {
  return makeField({
    kind: 'bool',
    default: fallback,
    parse: (value, plugin, field) => {
      if (message === undefined) return booleanOption(plugin, value, field, resolveDefault(fallback))
      if (value === undefined) return resolveDefault(fallback)
      if (typeof value !== 'boolean') throw new TypeError(format(message, plugin, field))
      return value
    },
  })
}

export function int({ min = 0, default: fallback, required = false, message } = {}) {
  if (!Number.isSafeInteger(min)) throw new TypeError('fields: int({min}) must be a safe integer')
  return makeField({
    kind: 'int',
    default: fallback,
    parse: (value, plugin, field) => {
      if (value === undefined) {
        if (required) requiredInt(plugin, value, field, min)
        return resolveDefault(fallback)
      }
      if (message !== undefined) {
        if (!Number.isSafeInteger(value) || value < min) throw new TypeError(format(message, plugin, field))
        return value
      }
      return requiredInt(plugin, value, field, min)
    },
  })
}

export function text({ required = false, default: fallback, allowEmpty = true, message } = {}) {
  return makeField({
    kind: 'text',
    default: fallback,
    parse: (value, plugin, field) => {
      if (required && message === undefined && allowEmpty) return requiredText(plugin, value, field)
      if (value === undefined) {
        if (required) requiredText(plugin, value, field)
        return resolveDefault(fallback)
      }
      if (typeof value !== 'string') {
        throw new TypeError(message === undefined
          ? `${plugin}: ${field} must be a string`
          : format(message, plugin, field))
      }
      if (!allowEmpty && value.length === 0) {
        throw new TypeError(message === undefined
          ? `${plugin}: ${field} must be a non-empty string`
          : format(message, plugin, field))
      }
      return required && value.length === 0 ? undefined : value
    },
  })
}

export function stringList({
  required = false, default: fallback, dedupe = false, trim = false,
  allowEmpty = false, as = 'array', message, emptyMessage,
} = {}) {
  const shapeTemplate = message ?? '{plugin}: {field} must be an array of non-empty strings'
  const emptyTemplate = emptyMessage ?? shapeTemplate
  return makeField({
    kind: 'stringList',
    default: fallback,
    parse: (value, plugin, field) => {
      if (value === undefined) {
        if (required) throw new TypeError(format(shapeTemplate, plugin, field))
        return resolveDefault(fallback)
      }
      if (!Array.isArray(value)) throw new TypeError(format(shapeTemplate, plugin, field))
      if (value.length === 0 && !allowEmpty) throw new TypeError(format(shapeTemplate, plugin, field))
      const items = []
      for (const item of value) {
        if (typeof item !== 'string') throw new TypeError(format(shapeTemplate, plugin, field))
        const trimmed = trim ? item.trim() : item
        if (trimmed.length === 0) {
          if (trim) continue
          throw new TypeError(format(shapeTemplate, plugin, field))
        }
        items.push(trimmed)
      }
      if (items.length === 0 && !allowEmpty) throw new TypeError(format(emptyTemplate, plugin, field))
      const list = dedupe ? [...new Set(items)] : items
      return as === 'set' ? new Set(list) : list
    },
  })
}

export function passthrough(parse, { default: fallback } = {}) {
  if (typeof parse !== 'function') throw new TypeError('fields: passthrough(parse) requires a function')
  return makeField({ kind: 'passthrough', default: fallback, parse })
}

export function enumOf(values, { default: fallback, required = false, message } = {}) {
  const allowed = [...values]
  if (allowed.length === 0) throw new TypeError('fields: enumOf(values) must not be empty')
  const template = message ?? `{plugin}: {field} must be one of ${allowed.map((item) => JSON.stringify(item)).join(', ')}`
  return makeField({
    kind: 'enum',
    default: fallback,
    parse: (value, plugin, field) => {
      if (value === undefined) {
        if (required) throw new TypeError(format(template, plugin, field))
        return resolveDefault(fallback)
      }
      if (!allowed.includes(value)) throw new TypeError(format(template, plugin, field))
      return value
    },
  })
}

export function defineConfig(fields) {
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
    throw new TypeError('fields: defineConfig(fields) requires an object of field declarations')
  }
  const entries = Object.entries(fields)
  for (const [, spec] of entries) makeField(spec)
  const allowedKeys = new Set(entries.map(([key]) => key))
  const parse = (source, plugin) => {
    const config = validateConfig(plugin, source, allowedKeys)
    const normalized = {}
    for (const [key, spec] of entries) normalized[key] = spec.parse(config[key], plugin, key)
    return normalized
  }
  return { allowedKeys, parse, fields }
}
