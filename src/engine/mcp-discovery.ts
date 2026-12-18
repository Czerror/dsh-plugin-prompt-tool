import { createHash } from 'node:crypto'
import type { PromptPresentation } from '@deepseek-ai/dsh-system-prompt'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ToolStep } from './tool-scope.ts'
import { UNLOCK_TOOLS } from './discovery.ts'
import { record } from './registry/definitions.ts'
import { mcpToolOwner, officialMcpServer } from './mcp-tool-owners.ts'

export interface McpCandidate {
  name: string
  description: string
  loader: string
  raw: string
  loaded: boolean
}

export function describeMcpLoaders(step: ToolStep, view: ReadonlyMap<string, ToolDefinition>) {
  if (step.discoveryTool !== UNLOCK_TOOLS || !view.has(UNLOCK_TOOLS)) return view
  let result: Map<string, ToolDefinition> | undefined
  for (const [name, tool] of view) {
    const server = officialMcpServer(tool)
    if (!server || mcpToolOwner(tool)?.serverName !== server) continue
    const properties = tool.parameters.properties
    if (!record(properties) || !record(properties.tools)) continue
    result ??= new Map(view)
    result.set(name, {
      ...tool,
      description: `Load tools from MCP server ${server}. Find raw names with ${UNLOCK_TOOLS} (query). Check declarations next step.`,
      parameters: { ...tool.parameters, properties: { ...properties,
        tools: { ...properties.tools, description: 'Exact raw tool names from this server.' },
      } },
    })
  }
  return result ?? view
}

// dsh-mcp-client 的 publicToolName 不在包导出中，非标准名称须以同一公开名核对 deny。
function publicName(server: string, raw: string) {
  const joined = `mcp__${server}__${raw}`
  const normalized = joined.replace(/[^A-Za-z0-9_-]/g, '_')
  if (normalized === joined && joined.length <= 64) return joined
  const hash = createHash('sha256').update(`${server}\0${raw}`).digest('hex').slice(0, 12)
  return normalized.slice(0, 51) + '_' + hash
}

function catalog(step: ToolStep, loader: ToolDefinition, expected?: string) {
  const server = officialMcpServer(loader)
  if (!server || !step.projected?.has(loader.name) || step.candidates.get(loader.name) !== loader
    || mcpToolOwner(loader)?.serverName !== server || typeof loader.guidance?.text !== 'function') return
  const source = loader.guidance.text([loader.name])
  if (!source || expected !== undefined && source !== expected) return
  const heading = `### On-demand tools from MCP server ${server}`
  const [title, instruction, body, extra] = source.split('\n\n')
  if (title !== heading || !instruction?.includes(loader.name) || !body || extra !== undefined) return

  const items: McpCandidate[] = []
  for (const line of body.split('\n')) {
    const match = /^- (\S+?)(?:: (.*))?$/u.exec(line)
    if (!match) return
    const raw = match[1]!
    const name = publicName(server, raw)
    if (step.deniesRequest?.(name)) continue
    items.push({ name, description: match[2] ?? '', loader: loader.name, raw, loaded: step.projected.has(name) })
  }
  return { heading, items }
}

export function mcpCandidates(step: ToolStep | undefined, visible: readonly ToolDefinition[]) {
  const matches: McpCandidate[] = []
  if (step?.status !== 'sealed' || step.discoveryTool !== UNLOCK_TOOLS || !step.projected?.has(UNLOCK_TOOLS)) return matches
  for (const tool of visible) {
    if (!tool.name.endsWith('__load_tools')) continue
    const result = catalog(step, tool)
    if (result) for (const item of result.items) matches.push(item)
  }
  return matches
}

export function compactMcpCatalogs(presentation: PromptPresentation, step?: ToolStep): PromptPresentation {
  if (step?.discoveryTool !== UNLOCK_TOOLS || !step.projected?.has(UNLOCK_TOOLS)) return presentation
  let changed = false
  const sections = presentation.sections.map(section => {
    if (section.retire || section.complete || !section.text || !section.name.startsWith('mcp:')) return section
    const server = /^mcp:([A-Za-z0-9_-]{1,32}):tools$/.exec(section.name)?.[1]
    const loader = server && step.candidates.get(`mcp__${server}__load_tools`)
    if (!loader) return section
    const result = catalog(step, loader, section.text)
    if (!result) return section
    const text = `${result.heading} (${result.items.length})\nSearch with ${UNLOCK_TOOLS} (query). Pass raw names to ${loader.name} (tools).`
    changed = true
    return { ...section, text }
  })
  return changed ? { ...presentation, sections } : presentation
}
