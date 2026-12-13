export const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
export const CONTEXT_ACTIVATION_STRATEGY = 'context-activation'

export function freezeDefinition<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const child of Object.values(value)) {
    if (child !== null && typeof child === 'object') freezeDefinition(child)
  }
  return value
}

export function indexDefinitions<T extends object>(family: string, entries: Iterable<readonly [string, T]>) {
  const index: Record<string, T> = Object.create(null)
  for (const [id, definition] of entries) {
    if (!id.trim() || Object.hasOwn(index, id)) throw new TypeError(`${family} 注册标识为空或重复：${id}`)
    freezeDefinition(definition)
    index[id] = definition
  }
  return Object.freeze(index)
}
