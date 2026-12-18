import type { CompiledRule } from './compile/rule-definition.ts'

export const UNLOCK_TOOLS = 'unlock_tools'
export const LEGACY_TOOL_SEARCH = 'tool_search'
export const discoveryName = (name: string) => name === LEGACY_TOOL_SEARCH ? UNLOCK_TOOLS : name

export interface DiscoveryUnlock {
  tool: string
  key: string
}

export interface DiscoveryAdapterMetadata {
  kind: string
  tool: string
  unlock?: DiscoveryUnlock
}

export interface DiscoveryRegistry {
  register(agent: unknown, kind: string, adapter: DiscoveryAdapterMetadata): () => void
  get(agent: unknown, kind: string): DiscoveryAdapterMetadata | undefined
}

export function createDiscoveryRegistry(): DiscoveryRegistry {
  const byAgent = new WeakMap<object, Map<string, DiscoveryAdapterMetadata>>()
  const assertAdapter = (kind: string, adapter: DiscoveryAdapterMetadata) => {
    if (typeof kind !== 'string' || kind.length === 0) throw new TypeError('discovery adapter kind must be a non-empty string')
    if (adapter === null || typeof adapter !== 'object') throw new TypeError(`discovery adapter "${kind}" must be an object`)
    if (typeof adapter.tool !== 'string' || adapter.tool.length === 0) {
      throw new TypeError(`discovery adapter "${kind}" needs a tool name`)
    }
    if (adapter.unlock !== undefined) {
      for (const field of ['tool', 'key'] as const) {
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
      let entries = byAgent.get(agent as object)
      if (entries === undefined) {
        entries = new Map<string, DiscoveryAdapterMetadata>()
        byAgent.set(agent as object, entries)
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
      return byAgent.get(agent as object)?.get(kind)
    },
  }
}

export const DISCOVERY_ADAPTER_ROWS: Readonly<Record<string, string>> = Object.freeze({
  tools: 'tool-search',
  skills: 'skill-search',
})

export const UNLOCKABLE_DISCOVERY_KINDS: ReadonlySet<string> = new Set(['tools'])

export function assertDiscoveryRows(rules: readonly unknown[], moduleIds: readonly string[] | undefined, moduleId: string) {
  const ids = new Set<string>(Array.isArray(moduleIds) ? moduleIds : [])
  const entries: readonly Pick<CompiledRule, 'enabled' | 'actions'>[] = Array.isArray(rules) ? rules : []
  for (const rule of entries) {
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
        throw new TypeError(`模块 ${moduleId} 使用 discovery kind "${kind}"，请在该模块的「配置能力」中添加 plugin.${row}`)
      }
    }
  }
}

export function unlockName(item: unknown) {
  return typeof item === 'string' ? item.trim() : ''
}

export function queryTokens(query: unknown) {
  return (typeof query === 'string' ? query : '').toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter(Boolean)
}

interface SearchFields { name?: unknown; description?: unknown }

export function scoreRows<T>(items: readonly T[], tokens: readonly string[], { nameOf, haystackOf }: {
  nameOf?: (item: T) => unknown
  haystackOf?: (item: T) => unknown
} = {}) {
  if (!Array.isArray(items) || tokens.length === 0) return []
  const name = nameOf ?? (item => (item as SearchFields)?.name)
  const haystack = haystackOf ?? (item => `${(item as SearchFields)?.name ?? ''} ${(item as SearchFields)?.description ?? ''}`)
  return items
    .map((item: T) => {
      const itemName = String(name(item) ?? '')
      const text = String(haystack(item) ?? '').toLowerCase()
      let score = 0
      for (const token of tokens) if (text.includes(token)) score += 1
      return { item, name: itemName, score, exact: tokens.includes(itemName.toLowerCase()) }
    })
    .filter((row) => row.name.length > 0)
}

export function rankRows<T extends { exact: boolean; score: number; name: string }>(rows: readonly T[], admit: (row: T) => boolean = row => row.exact || row.score >= 1) {
  return rows
    .filter(admit)
    .sort((a, b) => (Number(b.exact) - Number(a.exact)) || (b.score - a.score) || a.name.localeCompare(b.name))
}

export function renderRows<T>(rows: readonly T[], { limit, noun, lineOf, emptyText, footer, warnings = [] }: {
  query?: string
  limit?: number
  noun?: string
  lineOf?: (row: T) => string
  emptyText?: string
  footer?: string
  warnings?: readonly string[]
} = {}) {
  const matches = rows.slice(0, limit)
  if (matches.length === 0) return [emptyText!]
  const truncated = limit !== undefined && rows.length > limit
  const lines = [`Matching ${noun} (${matches.length}${truncated ? ` of ${rows.length}` : ''}):`]
  for (const row of matches) lines.push(lineOf!(row))
  if (truncated) lines.push(`(first ${limit} matches shown — try an exact name or a more specific keyword)`)
  for (const warning of warnings) lines.push(warning)
  if (footer !== undefined && footer.length > 0) lines.push(footer)
  return lines
}
