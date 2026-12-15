import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

export const name = 'tool-search'

export const inject = ['tools']

import { toJsonSchema } from './shared.ts'
import { type DiscoveryRegistry, renderRows, rankRows, scoreRows, queryTokens } from './discovery.ts'
import { toolScopeSnapshot } from './tool-scope.ts'
import { DISCOVERY_SERVICE } from './service-names.ts'

export const MAX_RESULTS = 25

const DESC_LIMIT = 90

const MAX_GROUPS = 24

const RESIDENT = ['bash', 'pwsh', 'read', 'write', 'edit', 'glob', 'grep', 'todo_write', 'skill_search', 'skill_load']



export { queryTokens }

export function groupKeyOf(name: unknown) {
  if (typeof name !== 'string' || name.length === 0) return undefined
  if (name.startsWith('mcp__')) {
    const parts = name.split('__')
    return parts.length >= 2 ? `${parts[0]}__${parts[1]}__*` : `${name}*`
  }
  const cut = name.indexOf('_')
  return cut <= 0 ? name : `${name.slice(0, cut)}_*`
}

export function summarizeCatalog(schemas: readonly Pick<ToolDefinition, 'name'>[]) {
  const counts = new Map<string, number>()
  for (const schema of Array.isArray(schemas) ? schemas : []) {
    const key = groupKeyOf(schema?.name)
    if (key === undefined) continue
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const sorted = [...counts.entries()].sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
  const head = sorted.slice(0, MAX_GROUPS)
  const tail = sorted.slice(MAX_GROUPS)
  const parts = head.map(([key, count]) => `${key}(${count})`)
  if (tail.length > 0) parts.push(`其他 ${tail.length} 组(${tail.reduce((sum, [, n]) => sum + n, 0)})`)
  return { total: [...counts.values()].reduce((sum, n) => sum + n, 0), text: parts.join(' ') }
}

export function scoreTools(schemas: readonly Pick<ToolDefinition, 'name' | 'description'>[], wanted: readonly string[]) {
  return rankRows(scoreRows(schemas, wanted)).map((row) => ({ ...row, schema: row.item }))
}

export function unlockNames(value: unknown) {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const name = item.trim()
    if (name.length > 0) seen.add(name)
  }
  return [...seen]
}

export function renderMatches(scored: ReturnType<typeof scoreTools>, query: string) {
  return renderRows(scored, {
    query,
    limit: MAX_RESULTS,
    noun: 'tools',
    emptyText: `No tools match "${query}". An empty result only means no tool matched your keywords — if you need a specific tool, unlock it directly by exact name, e.g. tool_search({"toolNames":["web_search"]}).`,
    lineOf: ({ schema, name, exact }) => `- ${name}${exact ? ' (exact)' : ''}: ${String(schema?.description ?? '').split('\n')[0]!.slice(0, DESC_LIMIT)}`,
    footer: 'Search matches are catalog candidates, not callable declarations. Exact names are unlocked with tool_search({"toolNames": ["<exact name>"]}); readiness is confirmed by the updated tool declarations (tools:sdk in PTC) on the next model request.',
  })
}

export function createToolSearchDefinition(ctx: Context, options: {
  resident?: readonly string[]
  unlockKey?: string
  tool?: string
} = {}): ToolDefinition {
  const resident = options.resident ?? RESIDENT
  const unlockKey = options.unlockKey ?? 'toolNames'
  return {
    name: options.tool ?? 'tool_search',
    description: [
      'Discover catalog tools and submit exact names for unlocking on the next model request.',
      '',
      `Common resident tools: ${resident.join(', ')}. This tool discovers and unlocks non-MCP catalog entries.`,
      '',
      '`query` searches names and descriptions; 1-2 short keywords work best. No arguments returns catalog group counts (`<prefix>_*(count) ...`). Search results only establish discovery.',
      `\`${unlockKey}\` submits exact names for unlocking from the NEXT model request, without waiting for another user message. The session retains these names, subject to tool availability and visibility rules.`,
      '',
      'For MCP tools, use the official server loader when configured for on-demand loading. Eager MCP tools follow the static allow list.',
      'A needed tool is ready when the updated tool declarations (tools:sdk in PTC) include it on the next model request. Neither a search match nor an unlock receipt establishes readiness; absence from the current declarations does not establish nonexistence. An empty search only means the keywords did not match. Completion of a tool operation requires its actual result and the evidence the task calls for.',
    ].join('\n'),
    parameters: toJsonSchema({
      query: { type: 'string', required: false, description: 'search keywords (e.g. "web", "subagent", "github")' },
      [unlockKey]: {
        type: 'array',
        required: false,
        items: { type: 'string' },
        description: 'exact tool names to unlock for the next request',
      },
    }),
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string' } }, required: ['text'] },
      render: (_args, value: { text: string }) => [{ type: 'text', text: value.text }],
    },
    async execute(args: Record<string, unknown>, exec) {
      const query = typeof args?.query === 'string' ? args.query.trim() : ''
      const requested = unlockNames(args?.[unlockKey])
      const unlock = requested.filter(name => !name.startsWith('mcp__'))
      const lines = []
      if (requested.length !== unlock.length) lines.push('MCP names were ignored. Use the official server loader where configured, or use a static allow entry for eager MCP tools.')
      if (unlock.length > 0) lines.push(`Unlocked for the next request: ${unlock.join(', ')}. Confirm readiness in the updated tool declarations (tools:sdk in PTC) on the next model request; this receipt does not verify tool existence or availability.`)
      if (query.length === 0 && requested.length > 0) return { text: lines.join('\n') }
      let schemas
      try {
        const catalog = toolScopeSnapshot(ctx.tools, exec?.agent)
        if (catalog.complete === false) lines.push('The current root does not expose its full binding catalog.')
        schemas = catalog.visible.filter(tool => !tool?.name?.startsWith('mcp__'))
      } catch (error) {
        return { text: [...lines, `catalog search unavailable: ${String((error as { message?: unknown } | null)?.message ?? error)}`].join('\n') }
      }
      if (query.length === 0) {
        const summary = summarizeCatalog(schemas)
        lines.push(
          summary.total === 0
            ? 'The catalog is empty — nothing to unlock.'
            : `Catalog groups (${summary.total} tools): ${summary.text}`,
          'Search with `query`, or unlock by exact name with `toolNames`.',
        )
        return { text: lines.join('\n') }
      }
      lines.push(...renderMatches(scoreTools(schemas, queryTokens(query)), query))
      return { text: lines.join('\n') }
    },
  }
}

export const discoveryAdapter = Object.freeze({
  kind: 'tools',
  tool: 'tool_search',
  unlock: Object.freeze({ tool: 'tool_search', key: 'toolNames' }),
})

export function apply(ctx: Context, _config: unknown, options: { agent?: Agent } = {}) {
  const registered = ctx.tools.register(createToolSearchDefinition(ctx))
  const registry: DiscoveryRegistry | undefined = typeof ctx.get === 'function' ? ctx.get(DISCOVERY_SERVICE) : undefined
  const disposeAdapter = registry === undefined ? undefined : registry.register(options.agent, 'tools', discoveryAdapter)
  return () => {
    if (typeof disposeAdapter === 'function') disposeAdapter()
    if (typeof registered === 'function') registered()
  }
}
