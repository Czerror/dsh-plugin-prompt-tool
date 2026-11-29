import { createRequire } from 'node:module'
import { cordisRoot } from './shared.mjs'
import { resolveHostPackage } from './host-package.mjs'

const owners = new WeakMap()
const MCP_CLIENT = '@deepseek-ai/dsh-mcp-client'
const require = createRequire(import.meta.url)

function isOfficialMcpCallback(fiber) {
  const baseUrl = fiber.ctx.baseUrl
  const entry = typeof baseUrl === 'string' && baseUrl.startsWith('file:') ? new URL(baseUrl) : process.argv[1]
  const resolve = entry ? createRequire(entry) : require
  for (const locate of [
    () => resolve.resolve(MCP_CLIENT),
    () => createRequire(resolve.resolve('@deepseek-ai/dsh-mcp-manager')).resolve(MCP_CLIENT),
    () => resolveHostPackage(MCP_CLIENT),
  ]) {
    try {
      if (require(locate()).apply === fiber.runtime.callback) return true
    } catch { /* Optional host package or an unavailable resolution origin. */ }
  }
  return false
}

/** Observe official on-demand registrations without changing their Cordis scopes. */
export function installMcpToolOwners(ctx) {
  const verified = new WeakMap()
  return cordisRoot(ctx).on('internal/get', (caller, name, _error, next) => {
    const service = next()
    if (name !== 'tools') return service
    for (let fiber = caller.fiber; fiber.runtime; fiber = fiber.parent.fiber) {
      if (fiber.runtime.name !== 'mcp-client') continue
      const { toolLoading, serverName } = fiber.config
      if (toolLoading !== 'on-demand') return service
      let trusted = verified.get(fiber)
      if (trusted === undefined) {
        trusted = isOfficialMcpCallback(fiber)
        verified.set(fiber, trusted)
      }
      if (!trusted) return service
      const owner = { fiber, serverName }
      return new Proxy(service, {
        get(target, key, receiver) {
          const member = Reflect.get(target, key, receiver)
          if (key !== 'register') return member
          return definition => {
            const dispose = Reflect.apply(member, receiver, [definition])
            const registration = { owner }
            const live = owners.get(definition) ?? new Set()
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

export function mcpToolOwner(definition) {
  if (!definition) return undefined
  const live = owners.get(definition)
  return live?.values().next().value?.owner
}
