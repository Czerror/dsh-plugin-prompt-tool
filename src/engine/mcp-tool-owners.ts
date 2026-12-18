import { createRequire } from 'node:module'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { cordisRoot } from './shared.ts'
import { resolveHostPackage } from './host-package.ts'

interface McpToolOwner { fiber: object; serverName: string }

const owners = new WeakMap<object, Set<{ owner: McpToolOwner }>>()
const MCP_CLIENT = '@deepseek-ai/dsh-mcp-client'
const require = createRequire(import.meta.url)

function isOfficialMcpCallback(fiber: Fiber) {
  const baseUrl = fiber.ctx.baseUrl
  const entry = typeof baseUrl === 'string' && baseUrl.startsWith('file:') ? new URL(baseUrl) : process.argv[1]
  const resolve = entry ? createRequire(entry) : require
  for (const locate of [
    () => resolve.resolve(MCP_CLIENT),
    () => createRequire(resolve.resolve('@deepseek-ai/dsh-mcp-manager')).resolve(MCP_CLIENT),
    () => resolveHostPackage(MCP_CLIENT),
  ]) {
    try {
      const client: { apply?: unknown } = require(locate())
      if (client.apply === fiber.runtime!.callback) return true
    } catch {}
  }
  return false
}

export function installMcpToolOwners(ctx: Context): () => void {
  const verified = new WeakMap<Fiber, boolean>()
  const root = cordisRoot(ctx) as Context
  return root.on('internal/get', (caller, name, _error, next) => {
    const service: unknown = next()
    if (name !== 'tools') return service
    for (let fiber = caller.fiber; fiber.runtime; fiber = fiber.parent.fiber) {
      if (fiber.runtime.name !== 'mcp-client') continue
      const { toolLoading, serverName }: { toolLoading: string; serverName: string } = fiber.config
      if (toolLoading !== 'on-demand') return service
      let trusted = verified.get(fiber)
      if (trusted === undefined) {
        trusted = isOfficialMcpCallback(fiber)
        verified.set(fiber, trusted)
      }
      if (!trusted) return service
      const owner = { fiber, serverName }
      return new Proxy(service as Context['tools'], {
        get(target, key, receiver) {
          if (key !== 'register') return Reflect.get(target, key, receiver)
          const member = Reflect.get(target, key, receiver)
          return (definition: ToolDefinition) => {
            const dispose = Reflect.apply(member, receiver, [definition])
            const registration = { owner }
            const live = owners.get(definition) ?? new Set<{ owner: McpToolOwner }>()
            live.add(registration)
            owners.set(definition, live)
            return () => {
              try { return dispose() } finally { live.delete(registration) }
            }
          }
        },
      })
    }
    return service
  }, { global: true })
}

export function mcpToolOwner(definition: unknown): McpToolOwner | undefined {
  if (!definition) return undefined
  const live = owners.get(definition as object)
  return live?.values().next().value?.owner
}

export function officialMcpServer(definition?: ToolDefinition) {
  if (!definition?.name.endsWith('__load_tools') || definition.guidance?.order !== 'MCP_SERVERS') return undefined
  const server = /^mcp:([A-Za-z0-9_-]{1,32}):tools$/.exec(definition.guidance.section ?? '')?.[1]
  return server && definition.name === `mcp__${server}__load_tools` ? server : undefined
}
