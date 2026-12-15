import { record } from './registry/definitions.ts'

export interface SessionLike {
  header?: { delegationDepth?: number } | null
}

export type WarnOnce = (message: string, key?: string) => void

export function cordisRoot(ctx: unknown): object | undefined {
  if (ctx == null) return
  const owner = ctx as { root?: object; [key: symbol]: object | undefined }
  return owner[Symbol.for('cordis.root')] ?? owner.root
}

export const PROMOTE_EVENTS = {
  'tool-call': ['tool/call'],
  'assistant-message': ['assistant/message'],
  either: ['tool/call', 'assistant/message'],
}

export function parsePromoteOn(pluginName: string, value: unknown) {
  if (value === undefined || value === 'either') return PROMOTE_EVENTS.either
  if (value === 'tool-call' || value === 'assistant-message') return PROMOTE_EVENTS[value]
  throw new TypeError(`${pluginName}: promoteOn must be one of "tool-call", "assistant-message", "either"; got ${JSON.stringify(value)}`)
}

export function booleanOption(pluginName: string, value: unknown, field: string, fallback: boolean) {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') {
    throw new TypeError(`${pluginName}: ${field} must be a boolean`)
  }
  return value
}

export function requiredInt(pluginName: string, value: unknown, field: string, minimum: number) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) {
    throw new TypeError(`${pluginName}: ${field} must be an integer >= ${minimum}`)
  }
  return value
}

export function requiredText(pluginName: string, value: unknown, field: string) {
  if (typeof value !== 'string') {
    throw new TypeError(`${pluginName}: ${field} must be a string — 默认文案归模板/预设，请在本预设或组合源提供`)
  }
  return value.length > 0 ? value : undefined
}

export function validateConfig(pluginName: string, source: unknown, allowedKeys: ReadonlySet<string>) {
  const config = source === undefined ? {} : source
  if (!record(config)) {
    throw new TypeError(`${pluginName}: config must be an object`)
  }
  const unknown = Object.keys(config).filter((key) => !allowedKeys.has(key))
  if (unknown.length > 0) {
    throw new TypeError(
      `${pluginName}: unknown config key(s) ${unknown.join(', ')} — allowed keys: ${[...allowedKeys].sort().join(', ')}`,
    )
  }
  return config
}

export const WARN_ONCE_LIMIT = 64
const WARN_ONCE_SUPPRESSED = Symbol('warnOnceSuppressed')

export function createWarnOnce(ctx: { logger?: { warn(message: string): void } } | undefined, pluginName: string): WarnOnce {
  const seen = new Set<string | symbol>()
  return (message, key = message) => {
    if (seen.has(key)) return
    const suppressed = seen.size >= WARN_ONCE_LIMIT
    if (suppressed) {
      if (seen.has(WARN_ONCE_SUPPRESSED)) return
      message = `${pluginName}: 后续告警已抑制（已达 ${WARN_ONCE_LIMIT} 条不同告警上限）`
    }
    try {
      if (!ctx?.logger) return
      ctx.logger.warn(message)
    } catch {
      return
    }
    seen.add(suppressed ? WARN_ONCE_SUPPRESSED : key)
  }
}

export function newMessageId(prefix: string) {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export function extractText(input: unknown) {
  const message = record(input) ? input : undefined
  if (!message) return ''
  const payload = record(message.message)
    ? message.message
    : message
  const content = Array.isArray(payload.content) ? payload.content : []
  return content.map((block) => (typeof block === 'string' ? block : (block?.text ?? ''))).join(' ').trim()
}

export function isDelegated(session: SessionLike | null | undefined) {
  return (session?.header?.delegationDepth ?? 0) > 0
}

export function matchesAudience(declared: unknown, target: unknown) {
  return declared == null || declared === target
}

export function isFlashModel(modelId: unknown) {
  return typeof modelId === 'string' && /flash/i.test(modelId)
}

export function matchesModel(scope: unknown, model: unknown) {
  if (scope == null || scope === 'all') return true
  if (typeof model !== 'string' || model.trim().length === 0) return false
  const isFlash = isFlashModel(model)
  return scope === 'flash' ? isFlash : !isFlash
}

export interface SchemaField { type: string; description?: string; items?: unknown; required?: boolean }

export function toJsonSchema(spec: Record<string, SchemaField>) {
  const properties: Record<string, SchemaField> = {}
  const required: string[] = []
  for (const [key, meta] of Object.entries(spec || {})) {
    const prop: SchemaField = { type: meta.type }
    if (meta.description) prop.description = meta.description
    if (meta.items) prop.items = meta.items
    properties[key] = prop
    if (meta.required) required.push(key)
  }
  return { type: 'object', properties, required, additionalProperties: false }
}

export function parseToolNames(value: unknown) {
  if (typeof value !== 'string' || value.trim() === '') return []
  return value.split(',').map((item) => item.trim()).filter((item) => item.length > 0)
}

export function getService<T>(ctx: { get(name: string): unknown }, name: string): T | undefined {
  try {
    return typeof ctx.get === 'function' ? ctx.get(name) as T | undefined : undefined
  } catch {
    return undefined
  }
}

export function keepDisposer(ctx: unknown, disposer: unknown, label?: string) {
  if (typeof disposer !== 'function') return
  try {
    if (record(ctx) && typeof ctx.effect === 'function') {
      ctx.effect(() => disposer, label)
      return
    }
  } catch {
  }
}
export const MAX_TRACKED_SESSIONS = 4096

interface StateOptions {
  weak?: boolean
  limit?: number
  evict?: 'clear' | 'oldest' | null
  reset?: (session: object, event: unknown) => boolean
}

type KeyedSession = { id?: string }

export function sessionState<T>(ctx: unknown, create: () => T, { weak = false, limit = MAX_TRACKED_SESSIONS, evict = 'clear', reset }: StateOptions = {}) {
  const strong = weak ? undefined : new Map<string, T>()
  const weakStore = weak ? new WeakMap<object, T>() : undefined
  const finite = !weak && typeof limit === 'number' && limit > 0 && evict !== null
  const peek = (session: KeyedSession) => weakStore ? weakStore.get(session)
    : session?.id === undefined ? undefined : strong?.get(session.id)
  const set = (session: KeyedSession, value: T) => {
    if (weakStore) weakStore.set(session, value)
    else {
      if (session?.id === undefined || !strong) return
      if (finite && strong.size >= limit) {
        if (evict === 'oldest') strong.delete(strong.keys().next().value!)
        else strong.clear()
      }
      strong.set(session.id, value)
    }
    return value
  }
  const get = (session: KeyedSession) => {
    const known = peek(session)
    return known === undefined ? set(session, create()) : known
  }
  const remove = (session: KeyedSession) => weakStore ? weakStore.delete(session)
    : session?.id !== undefined && strong?.delete(session.id) === true
  if (typeof reset === 'function' && record(ctx) && typeof ctx.on === 'function') {
    const disposer = ctx.on('session/event', (session: KeyedSession, event: unknown) => {
      try {
        if (reset(session, event) === true) remove(session)
      } catch {
      }
    })
    keepDisposer(ctx, disposer, 'session-state-reset')
  }
  return {
    get, peek, set, delete: remove,
    size: () => strong?.size ?? NaN,
    keys: () => strong ? [...strong.keys()] : [],
    clear: () => strong?.clear(),
    weak, limit: finite ? limit : null, evict: finite ? evict : null,
  }
}
