import { booleanOption, requiredInt, requiredText, validateConfig } from './shared.ts'

type FieldOptions<T> = { default?: T | (() => T); required?: boolean; message?: string }
type Defined<T> = { default: T | (() => T) } | { required: true }
type IntOptions = FieldOptions<number> & { min?: number }
type ListOptions = FieldOptions<readonly string[]> & {
  dedupe?: boolean; trim?: boolean; allowEmpty?: boolean; as?: 'array' | 'set'; emptyMessage?: string
}
export interface ConfigField<T = unknown> {
  kind: 'bool' | 'int' | 'text' | 'stringList' | 'enum' | 'passthrough'
  default?: unknown
  parse(value: unknown, plugin: string, field: string): T
}

const format = (template: string, plugin: string, field: string) =>
  String(template).replaceAll('{plugin}', plugin).replaceAll('{field}', field)

const resolveDefault = <T extends string | boolean | number | readonly string[] | undefined>(fallback: T | (() => T)) => typeof fallback === 'function' ? fallback() : fallback

const makeField = <T>(spec: ConfigField<T>) => {
  if (spec === null || typeof spec !== 'object' || typeof spec.parse !== 'function') {
    throw new TypeError('fields: a field must be produced by bool()/int()/text()/stringList()/enumOf()')
  }
  return spec
}

export function bool({ default: fallback = false, message }: FieldOptions<boolean> = {}) {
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

export function int(options: IntOptions & Defined<number>): ConfigField<number>
export function int(options?: IntOptions): ConfigField<number | undefined>
export function int({ min = 0, default: fallback, required = false, message }: IntOptions = {}) {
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
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) throw new TypeError(format(message, plugin, field))
        return value
      }
      return requiredInt(plugin, value, field, min)
    },
  })
}

export function text({ required = false, default: fallback, allowEmpty = true, message }: FieldOptions<string> & { allowEmpty?: boolean } = {}) {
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
}: ListOptions = {}) {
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

export function passthrough<T>(parse: ConfigField<T>['parse'], { default: fallback }: FieldOptions<T> = {}) {
  if (typeof parse !== 'function') throw new TypeError('fields: passthrough(parse) requires a function')
  return makeField({ kind: 'passthrough', default: fallback, parse })
}

export function enumOf<T extends string>(values: readonly T[], options: FieldOptions<T> & Defined<T>): ConfigField<T>
export function enumOf<T extends string>(values: readonly T[], options?: FieldOptions<T>): ConfigField<T | undefined>
export function enumOf<T extends string>(values: readonly T[], { default: fallback, required = false, message }: FieldOptions<T> = {}) {
  const allowed = new Set<unknown>(values)
  if (allowed.size === 0) throw new TypeError('fields: enumOf(values) must not be empty')
  const template = message ?? `{plugin}: {field} must be one of ${values.map((item) => JSON.stringify(item)).join(', ')}`
  return makeField({
    kind: 'enum',
    default: fallback,
    parse: (value, plugin, field) => {
      if (value === undefined) {
        if (required) throw new TypeError(format(template, plugin, field))
        return resolveDefault(fallback)
      }
      if (!allowed.has(value)) throw new TypeError(format(template, plugin, field))
      return value as T
    },
  })
}

export function defineConfig<F extends Record<string, ConfigField>>(fields: F) {
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
    throw new TypeError('fields: defineConfig(fields) requires an object of field declarations')
  }
  const entries = Object.entries(fields)
  for (const [, spec] of entries) makeField(spec)
  const allowedKeys = new Set(entries.map(([key]) => key))
  const parse = (source: unknown, plugin: string) => {
    const config = validateConfig(plugin, source, allowedKeys)
    const normalized: Record<string, unknown> = {}
    for (const [key, spec] of entries) normalized[key] = spec.parse(config[key], plugin, key)
    return normalized as { [K in keyof F]: ReturnType<F[K]['parse']> }
  }
  return { allowedKeys, parse, fields }
}
