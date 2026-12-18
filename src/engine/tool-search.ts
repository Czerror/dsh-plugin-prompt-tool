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

const MAX_SUGGESTIONS = 5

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
  if (tail.length > 0) parts.push(`${tail.length} other groups (${tail.reduce((sum, [, n]) => sum + n, 0)} tools)`)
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
    emptyText: `No visible non-MCP tools matched "${query}". Try a different keyword.`,
    lineOf: ({ schema, name, exact }) => `- ${name}${exact ? ' (exact)' : ''}: ${String(schema?.description ?? '').split('\n')[0]!.slice(0, DESC_LIMIT)}`,
    footer: 'Use declared tools directly. Request only missing tools by exact name, then check the next model request for their declarations (tools:sdk in PTC).',
  })
}

export function createToolSearchDefinition(ctx: Context, options: {
  resident?: readonly string[]
  unlockKey?: string
  tool?: string
} = {}): ToolDefinition {
  const unlockKey = options.unlockKey ?? 'toolNames'
  return {
    name: options.tool ?? 'tool_search',
    description: [
      `Use declared tools directly. For missing non-MCP tools, request known exact names together in ${unlockKey}. Use query to find unknown names or omit arguments for group counts.`,
      ...(options.resident?.length ? [`Common resident tools: ${options.resident.join(', ')}.`] : []),
      'Check the next model request for updated declarations (tools:sdk in PTC). No user message is needed. Results and receipts do not grant access. Verify the actual outcome.',
      'Use the official server loader for on-demand MCP tools. Eager MCP tools follow the static allow list.',
    ].join('\n'),
    parameters: toJsonSchema({
      query: { type: 'string', required: false, description: 'search keywords (e.g. "web", "subagent", "github")' },
      [unlockKey]: {
        type: 'array',
        required: false,
        items: { type: 'string' },
        description: 'Exact non-MCP tool names to request',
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
      if (unlock.length > 0) lines.push(`Unlock requested: ${unlock.join(', ')}. Check the next model request for the tool declarations (tools:sdk in PTC). Existence and availability are unverified.`)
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
            ? 'No non-MCP tools are visible in this catalog.'
            : `Catalog groups (${summary.total} tools): ${summary.text}`,
          `Search with query or request exact names with ${unlockKey}.`,
        )
        return { text: lines.join('\n') }
      }
      const tokens = queryTokens(query)
      const matches = scoreTools(schemas, tokens)
      if (!matches.length && tokens.length === 1 && tokens[0]?.includes('_')) {
        const group = groupKeyOf(tokens[0])
        const related = schemas.filter(tool => groupKeyOf(tool.name.toLowerCase()) === group)
          .map(tool => tool.name).sort().slice(0, MAX_SUGGESTIONS)
        if (related.length) {
          lines.push(`No match for "${query}". Related names in ${group}: ${related.join(', ')}. Check declarations before requesting missing tools.`)
          return { text: lines.join('\n') }
        }
      }
      lines.push(...renderMatches(matches, query))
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
