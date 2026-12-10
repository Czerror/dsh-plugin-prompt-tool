export function createDiscoveryRegistry() {
  const byAgent = new WeakMap()
  const assertAdapter = (kind, adapter) => {
    if (typeof kind !== 'string' || kind.length === 0) throw new TypeError('discovery adapter kind must be a non-empty string')
    if (adapter === null || typeof adapter !== 'object') throw new TypeError(`discovery adapter "${kind}" must be an object`)
    if (typeof adapter.tool !== 'string' || adapter.tool.length === 0) {
      throw new TypeError(`discovery adapter "${kind}" needs a tool name`)
    }
    if (adapter.unlock !== undefined) {
      for (const field of ['tool', 'key']) {
        if (typeof adapter.unlock[field] !== 'string' || adapter.unlock[field].length === 0) {
          throw new TypeError(`discovery adapter "${kind}" unlock.${field} must be a non-empty string`)
        }
      }
    }
  }
  return {
    register(agent, kind, adapter) {
      if (agent === undefined || agent === null) return () => {}
      assertAdapter(kind, adapter)
      let entries = byAgent.get(agent)
      if (entries === undefined) {
        entries = new Map()
        byAgent.set(agent, entries)
      }
      const existing = entries.get(kind)
      if (existing !== undefined) {
        if (existing === adapter) return () => {}
        throw new Error(`discovery kind "${kind}" is already registered for this agent`)
      }
      entries.set(kind, adapter)
      return () => { if (entries.get(kind) === adapter) entries.delete(kind) }
    },
    get(agent, kind) {
      if (agent === undefined || agent === null) return undefined
      return byAgent.get(agent)?.get(kind)
    },
  }
}

export const DISCOVERY_ADAPTER_ROWS = Object.freeze({
  tools: 'tool-search',
  skills: 'skill-search',
})

export const UNLOCKABLE_DISCOVERY_KINDS = new Set(['tools'])

export function assertDiscoveryRows(rules, moduleIds, moduleId) {
  const ids = new Set(Array.isArray(moduleIds) ? moduleIds : [])
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (rule?.enabled === false) continue
    for (const action of Array.isArray(rule?.actions) ? rule.actions : []) {
      const discovery = action?.discovery
      if (discovery === undefined) continue
      const kind = discovery.kind
      const row = DISCOVERY_ADAPTER_ROWS[kind]
      if (row === undefined) {
        throw new TypeError(`模块 ${moduleId}：未知 discovery kind ${JSON.stringify(kind)} — 可用值：${Object.keys(DISCOVERY_ADAPTER_ROWS).join(', ')}`)
      }
      if (!ids.has(row)) {
        throw new TypeError(`模块 ${moduleId} 声明 discovery kind "${kind}"，但 modules 未包含 "${row}" 行 — 发现适配器必须作为引擎行装配`)
      }
    }
  }
}

export function queryTokens(query) {
  return (typeof query === 'string' ? query : '').toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter(Boolean)
}

export function scoreRows(items, tokens, { nameOf, haystackOf } = {}) {
  if (!Array.isArray(items) || tokens.length === 0) return []
  const name = nameOf ?? ((item) => item?.name)
  const haystack = haystackOf ?? ((item) => `${item?.name ?? ''} ${item?.description ?? ''}`)
  return items
    .map((item) => {
      const itemName = String(name(item) ?? '')
      const text = String(haystack(item) ?? '').toLowerCase()
      let score = 0
      for (const token of tokens) if (text.includes(token)) score += 1
      return { item, name: itemName, score, exact: tokens.includes(itemName.toLowerCase()) }
    })
    .filter((row) => row.name.length > 0)
}

export function rankRows(rows, admit = (row) => row.exact || row.score >= 1) {
  return rows
    .filter(admit)
    .sort((a, b) => (b.exact - a.exact) || (b.score - a.score) || a.name.localeCompare(b.name))
}

export function renderRows(rows, { limit, noun, lineOf, emptyText, footer, warnings = [] } = {}) {
  const matches = rows.slice(0, limit)
  if (matches.length === 0) return [emptyText]
  const lines = [`Matching ${noun} (${matches.length}${rows.length > limit ? ` of ${rows.length}` : ''}):`]
  for (const row of matches) lines.push(lineOf(row))
  if (rows.length > limit) lines.push(`(truncated at ${limit} — add tokens to narrow the query)`)
  for (const warning of warnings) lines.push(warning)
  if (footer !== undefined && footer.length > 0) lines.push(footer)
  return lines
}
