export function cordisRoot(ctx) {
  return ctx?.[Symbol.for('cordis.root')] ?? ctx?.root
}

export const PROMOTE_EVENTS = {
  'tool-call': ['tool/call'],
  'assistant-message': ['assistant/message'],
  either: ['tool/call', 'assistant/message'],
}

export function parsePromoteOn(pluginName, value) {
  if (value === undefined || value === 'either') return PROMOTE_EVENTS.either
  if (value === 'tool-call' || value === 'assistant-message') return PROMOTE_EVENTS[value]
  throw new TypeError(`${pluginName}: promoteOn must be one of "tool-call", "assistant-message", "either"; got ${JSON.stringify(value)}`)
}

export function booleanOption(pluginName, value, field, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') {
    throw new TypeError(`${pluginName}: ${field} must be a boolean`)
  }
  return value
}

export function requiredInt(pluginName, value, field, minimum) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new TypeError(`${pluginName}: ${field} must be an integer >= ${minimum}`)
  }
  return value
}

export function requiredText(pluginName, value, field) {
  if (typeof value !== 'string') {
    throw new TypeError(`${pluginName}: ${field} must be a string — 默认文案归模板/预设，请在本预设或组合源提供`)
  }
  return value.length > 0 ? value : undefined
}

export function validateConfig(pluginName, source, allowedKeys) {
  const config = source === undefined ? {} : source
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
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

export function createWarnOnce(ctx, pluginName) {
  const seen = new Set()
  return (message, key = message) => {
    if (seen.has(key)) return
    const suppressed = seen.size >= WARN_ONCE_LIMIT
    if (suppressed) {
      if (seen.has(WARN_ONCE_SUPPRESSED)) return
      message = `${pluginName}: 后续告警已抑制（已达 ${WARN_ONCE_LIMIT} 条不同告警上限）`
    }
    try {
      ctx.logger.warn(message)
    } catch {
      return
    }
    seen.add(suppressed ? WARN_ONCE_SUPPRESSED : key)
  }
}

export function newMessageId(prefix) {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export function extractText(message) {
  if (!message) return ''
  const payload = message && typeof message.message === 'object' && message.message !== null
    ? message.message
    : message
  const content = Array.isArray(payload.content) ? payload.content : []
  return content.map((block) => (typeof block === 'string' ? block : (block?.text ?? ''))).join(' ').trim()
}

export function isDelegated(session) {
  return (session?.header?.delegationDepth ?? 0) > 0
}

export function matchesAudience(declared, target) {
  return declared == null || declared === target
}

export function isFlashModel(modelId) {
  return typeof modelId === 'string' && /flash/i.test(modelId)
}

export function matchesModel(scope, model) {
  if (scope == null || scope === 'all') return true
  if (typeof model !== 'string' || model.trim().length === 0) return false
  const isFlash = isFlashModel(model)
  return scope === 'flash' ? isFlash : !isFlash
}

export function toJsonSchema(spec) {
  const properties = {}
  const required = []
  for (const [key, meta] of Object.entries(spec || {})) {
    const prop = { type: meta.type }
    if (meta.description) prop.description = meta.description
    if (meta.items) prop.items = meta.items
    properties[key] = prop
    if (meta.required) required.push(key)
  }
  return { type: 'object', properties, required, additionalProperties: false }
}

export function parseToolNames(value) {
  if (typeof value !== 'string' || value.trim() === '') return []
  return value.split(',').map((item) => item.trim()).filter((item) => item.length > 0)
}

export function getService(ctx, name) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

export function keepDisposer(ctx, disposer, label) {
  if (typeof disposer !== 'function') return
  try {
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => disposer, label)
      return
    }
  } catch {
  }
}
export const MAX_TRACKED_SESSIONS = 4096

/**
 * @param {object} ctx
 * @param {() => any} create
 * @param {object} [options]
 * @param {boolean} [options.weak]
 * @param {number} [options.limit]
 * @param {'clear'|'oldest'|null} [options.evict]
 * @param {(session: unknown, event: unknown) => boolean} [options.reset]
 * @returns {{get: Function, peek: Function, set: Function, delete: Function, size: () => number, keys: Function, clear: Function}}
 */
export function sessionState(ctx, create, { weak = false, limit = MAX_TRACKED_SESSIONS, evict = 'clear', reset } = {}) {
  const store = weak ? new WeakMap() : new Map()
  const keyOf = (session) => (weak ? session : session?.id)
  const finite = !weak && typeof limit === 'number' && limit > 0 && evict !== null
  const settle = () => {
    if (!finite) return
    if (store.size < limit) return
    if (evict === 'oldest') store.delete(store.keys().next().value)
    else store.clear()
  }
  const peek = (session) => (keyOf(session) === undefined ? undefined : store.get(keyOf(session)))
  const set = (session, value) => {
    const key = keyOf(session)
    if (key === undefined) return undefined
    settle()
    store.set(key, value)
    return value
  }
  const get = (session) => {
    const known = peek(session)
    return known === undefined ? set(session, create()) : known
  }
  const remove = (session) => {
    const key = keyOf(session)
    return key === undefined ? false : store.delete(key)
  }

  if (typeof reset === 'function' && typeof ctx?.on === 'function') {
    const disposer = ctx.on('session/event', (session, event) => {
      try {
        if (reset(session, event) === true) remove(session)
      } catch {
      }
    })
    keepDisposer(ctx, disposer, 'session-state-reset')
  }

  return {
    get,
    peek,
    set,
    delete: remove,
    size: () => (weak ? NaN : store.size),
    keys: () => (weak ? [] : [...store.keys()]),
    clear: () => { if (!weak) store.clear() },
    weak,
    limit: finite ? limit : null,
    evict: finite ? evict : null,
  }
}
