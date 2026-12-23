import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

export const name = 'unlock-tools'

export const inject = ['tools']

import { toJsonSchema } from './shared.ts'
import { type DiscoveryRegistry, UNLOCK_TOOLS, renderRows, rankRows, scoreRows, queryTokens, unlockName } from './discovery.ts'
import { toolScopeSnapshot, toolStepFor, type ToolStep } from './tool-scope.ts'
import { DISCOVERY_SERVICE } from './service-names.ts'
import { mcpCandidates, type McpCandidate } from './mcp-discovery.ts'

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

type Candidate = Pick<ToolDefinition, 'name' | 'description'> | McpCandidate

export function scoreTools(schemas: readonly Candidate[], wanted: readonly string[]) {
  const rows = scoreRows(schemas, wanted, {
    haystackOf: item => `${item.name} ${'raw' in item ? item.raw : ''} ${item.description}`,
  })
  for (const row of rows) if ('raw' in row.item && wanted.includes(row.item.raw.toLowerCase())) row.exact = true
  return rankRows(rows).map(row => ({ ...row, schema: row.item }))
}

export function unlockNames(value: unknown) {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  for (const item of value) {
    const name = unlockName(item)
    if (name.length > 0) seen.add(name)
  }
  return [...seen]
}

export function renderMatches(scored: ReturnType<typeof scoreTools>, query: string, declared?: ReadonlySet<string>, unlockKey = 'toolNames') {
  return renderRows(scored, {
    query,
    limit: MAX_RESULTS,
    noun: 'tools',
    emptyText: 'No visible tools matched. Try a different keyword.',
    lineOf: ({ schema, name, exact }) => {
      const summary = String(schema.description ?? '').split('\n')[0]!.slice(0, DESC_LIMIT)
      const route = 'loader' in schema && !schema.loaded ? ` → ${schema.loader} ${JSON.stringify({ tools: [schema.raw] })}`
        : 'loader' in schema || declared?.has(name) ? ' (declared)' : ''
      return `- ${name}${exact ? ' (exact)' : ''}${route}: ${summary}`
    },
    footer: `Use declared tools directly. For MCP use the indicated loader. Request other matches by exact name in ${unlockKey}. Check declarations next step (tools:sdk in PTC).`,
  })
}

function opsRoute(names: ReadonlySet<string>) {
  if (names.has('ops_discover_tool')) return 'For extra OPS tools use ops_discover_tool with query "id:<id>" to select an entry. Check the next SDK.'
  if (names.has('ops_load_sdk')) return 'For extra OPS tools use ops_load_sdk with tools set to raw names (omit ops_).'
  if (names.has('ops_discover_tools')) return 'For extra OPS tools use ops_discover_tools with query "select:ops_<name>".'
}

function requestFeedback(requested: string[], available: ReadonlySet<string>, step: ToolStep | undefined, complete: boolean) {
  const groups = new Map<string, string[]>()
  for (const name of requested) {
    const status = step?.deniesRequest?.(name) ? 'Blocked by visibility rules'
      : step?.projected?.has(name) && available.has(name) ? 'Already declared'
      : name.startsWith('mcp__') ? 'Use the official server loader for on-demand MCP tools. Eager MCP requires static access'
      : !available.has(name) ? complete ? 'Not found in the current catalog' : 'Availability unknown'
      : step?.discoveryTool ? 'Unlock requested' : 'No active unlock rule confirmed'
    const list = groups.get(status) ?? []
    list.push(name)
    groups.set(status, list)
  }
  return [...groups].map(([status, names]) => `${status}: ${names.join(', ')}.`)
}

export function createUnlockToolsDefinition(ctx: Context, options: {
  resident?: readonly string[]
  unlockKey?: string
  tool?: string
} = {}): ToolDefinition {
  const unlockKey = options.unlockKey ?? 'toolNames'
  return {
    name: options.tool ?? UNLOCK_TOOLS,
    description: [
      `Use declared tools directly. query searches registered tools and on-demand MCP catalogs without loading them. Request undeclared non-MCP matches, including OPS, by exact name in ${unlockKey}. Omit arguments for group counts.`,
      ...(options.resident?.length ? [`Common resident tools: ${options.resident.join(', ')}.`] : []),
      'Check the next model request for updated declarations (tools:sdk in PTC). No user message is needed. Results and receipts do not grant access. Verify the actual outcome.',
      'Use the declared OPS selector for OPS tools absent from the catalog and the official server loader for on-demand MCP tools.',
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
      const step = toolStepFor(exec) ?? undefined
      const lines: string[] = []
      let route: string | undefined
      let declared: Set<string>
      let schemas: Candidate[]
      try {
        const catalog = toolScopeSnapshot(ctx.tools, exec?.agent)
        if (catalog.complete === false) lines.push('The current root does not expose its full binding catalog.')
        const available = new Set(catalog.visible.map(tool => tool.name))
        if (requested.length) lines.push(...requestFeedback(requested, available, step, catalog.complete),
          'Check the next model request for declarations (tools:sdk in PTC). This receipt grants no permissions.')
        declared = new Set([...available].filter(name => step?.projected?.has(name)))
        route = opsRoute(declared)
        if (route && requested.some(name => name.startsWith('ops_') && !available.has(name) && !step?.deniesRequest?.(name))) lines.push(route)
        if (!query && requested.length) return { text: lines.join('\n') }
        schemas = catalog.visible.filter(tool => !tool.name.startsWith('mcp__') && !step?.deniesRequest?.(tool.name))
        for (const item of mcpCandidates(step, catalog.visible)) schemas.push(item)
      } catch (error) {
        return { text: [...lines, `catalog search unavailable: ${String((error as { message?: unknown } | null)?.message ?? error)}`].join('\n') }
      }
      if (query.length === 0) {
        const summary = summarizeCatalog(schemas)
        lines.push(
          summary.total === 0
            ? 'No tools are visible in this catalog.'
            : `Catalog groups (${summary.total} tools): ${summary.text}`,
          `Search with query. Request non-MCP matches with ${unlockKey}.`,
        )
        return { text: lines.join('\n') }
      }
      const tokens = queryTokens(query)
      const matches = scoreTools(schemas, tokens)
      if (!matches.length && tokens.length === 1 && tokens[0]?.includes('_') && !step?.deniesRequest?.(tokens[0])) {
        const group = groupKeyOf(tokens[0])
        if (group === 'ops_*' && route) {
          if (!lines.includes(route)) lines.push(route)
          return { text: lines.join('\n') }
        }
        const related = schemas.filter(tool => groupKeyOf(tool.name.toLowerCase()) === group)
          .map(tool => tool.name).sort().slice(0, MAX_SUGGESTIONS)
        if (related.length) {
          lines.push(`No match for "${query}". Related names in ${group}: ${related.join(', ')}. Check declarations before requesting missing tools.`)
          return { text: lines.join('\n') }
        }
      }
      lines.push(...renderMatches(matches, query, declared, unlockKey))
      return { text: lines.join('\n') }
    },
  }
}

export const discoveryAdapter = Object.freeze({
  kind: 'tools',
  tool: UNLOCK_TOOLS,
  unlock: Object.freeze({ tool: UNLOCK_TOOLS, key: 'toolNames' }),
})

export function apply(ctx: Context, _config: unknown, options: { agent?: Agent } = {}) {
  const registered = ctx.tools.register(createUnlockToolsDefinition(ctx))
  const registry: DiscoveryRegistry | undefined = typeof ctx.get === 'function' ? ctx.get(DISCOVERY_SERVICE) : undefined
  const disposeAdapter = registry === undefined ? undefined : registry.register(options.agent, 'tools', discoveryAdapter)
  return () => {
    if (typeof disposeAdapter === 'function') disposeAdapter()
    if (typeof registered === 'function') registered()
  }
}
