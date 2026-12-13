export function freezeDefinition(value: unknown): void {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return
  Object.freeze(value)
  const fields = value as Record<string, unknown>
  for (const key in fields) if (Object.hasOwn(fields, key)) freezeDefinition(fields[key])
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
