import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import type { Context, Plugin } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'
import { resolveHostPackage } from './host-package.ts'
import { resultTextOwners } from './result-text-owners.ts'
import { readLimitsDefinition, type ReadConfig, type ReadFactory } from './read-limits.ts'
import { delegationLimitsDefinition, type DelegationLimits } from './delegation-limits.ts'
import { toolStepFor } from './tool-scope.ts'

export type LimitContext = Partial<Pick<ToolExecution, 'name' | 'definition' | 'toolStep'>>
interface Owner { ctx: Context; active: boolean; installed(): boolean }
export interface ReadOwner extends Owner { kind: 'read'; config: ReadConfig; apply: ReadFactory }
type LimitOwner = ReadOwner | (Owner & { kind: keyof DelegationLimits })
interface ToolSource { limit?: LimitOwner['kind']; tool?: string; results?: string[] }
interface OfficialTool { apply: Plugin.Runtime['callback'] }
const owners = new WeakMap<ToolDefinition, LimitOwner>()
const depthCalls = new AsyncLocalStorage<{ owner: Owner; value: number }>()
const requireHost = createRequire(import.meta.url)
const sources = new Map<string, ToolSource>([
  ['tool-ask-user', { limit: 'askTimeout', tool: 'ask_user_question' }],
  ['tool-subagent', { limit: 'maxDepth', tool: 'subagent' }],
  ['tool-fs', { limit: 'read', tool: 'read', results: ['write', 'edit', 'apply_patch'] }],
  ['tool-web', { results: ['web_search', 'web_fetch'] }],
  ['tool-bash', { results: ['bash'] }],
  ['tool-pwsh', { results: ['pwsh'] }],
  ['tool-str-replace-editor', { results: ['str_replace_editor'] }],
])

function loadOfficialTool(name: string): OfficialTool | undefined {
  try { return requireHost(resolveHostPackage(name)) } catch { return undefined }
}

export function officialToolLimitOwner(definition: ToolDefinition | undefined) {
  const owner = owners.get(definition!)
  return owner?.active && owner.installed() ? owner : undefined
}

export function rememberToolLimitProjection(projection: ToolDefinition, owner: LimitOwner) {
  owners.set(projection, owner)
}

export function withOfficialDepth<T>(owner: Owner, value: number, run: () => T): T {
  return depthCalls.run({ owner, value }, run)
}

export function installOfficialToolLimitOwners(ctx: Context) {
  const classified = new WeakMap<Plugin.Runtime, (ToolSource & OfficialTool & { pkg: string }) | undefined>()
  let active = true
  const off = ctx.on('internal/get', (caller, name, _error, next) => {
    if (!active || (name !== 'tools' && name !== 'subagents')) return next()
    const depth = name === 'subagents' ? depthCalls.getStore() : undefined
    if (name === 'subagents' && depth === undefined) return next()
    const fiber = caller.fiber
    const runtime = fiber.runtime!
    if (runtime === undefined) return next()
    if (!classified.has(runtime)) {
      const descriptor = sources.get(runtime.name!)
      const pkg = descriptor === undefined ? undefined : '@deepseek-ai/dsh-' + runtime.name
      const plugin = pkg === undefined ? undefined : loadOfficialTool(pkg)
      classified.set(runtime, plugin?.apply === runtime.callback ? { ...descriptor, pkg: pkg!, apply: plugin.apply } : undefined)
    }
    const source = classified.get(runtime)
    if (source === undefined) return next()
    const config = fiber.effectiveConfig as { provider?: string; mode?: string }
    const isSpawn = source.limit === 'maxDepth' && config?.provider === 'spawn'
    const service: object | undefined = next()
    if (service === undefined) return service
    if (depth !== undefined) {
      if (!isSpawn || depth.owner.ctx.fiber !== fiber || depth.owner.active !== true || !depth.owner.installed()) return service
      return new Proxy(service, { get(target, property, receiver) {
        const method: unknown = Reflect.get(target, property, receiver)
        if (property !== 'resolveMaxDepth' || typeof method !== 'function') return method
        return (configured: unknown) => Reflect.apply(method, target, [configured === undefined ? depth.value : configured])
      } })
    }
    const isTimed = source.limit === 'askTimeout' && config?.mode === 'timed'
    const targetName = isTimed || isSpawn || source.limit === 'read' ? source.tool : undefined
    if (targetName === undefined && source.results === undefined) return service
    return new Proxy(service, { get(target, property, receiver) {
      const register: (definition: ToolDefinition, options?: unknown) => () => void = Reflect.get(target, property, receiver)
      if (property !== 'register') return register
      return (definition: ToolDefinition, options?: unknown) => {
        if (source.results?.includes(definition.name)) {
          let registered = true
          const marked = resultTextOwners.mark(definition, source.pkg, () => active && registered)
          const release = Reflect.apply(register, target, [marked, options])
          caller.effect(() => () => { registered = false })
          return () => { registered = false; return release() }
        }
        if (definition.name !== targetName) return Reflect.apply(register, target, [definition, options])
        const registration = { ctx: caller, active: true, installed: () => active }
        const owner: LimitOwner = source.limit === 'read'
          ? { kind: source.limit, ...registration, config: { ...config as ReadConfig }, apply: source.apply as ReadFactory }
          : { kind: source.limit!, ...registration }
        const mounted: ToolDefinition = { ...definition, execute(args, exec) {
          const step = toolStepFor(exec)
          const projected = owner.kind === 'read' ? readLimitsDefinition(definition, step)
            : delegationLimitsDefinition(definition, step)
          return projected.execute(args, exec)
        } }
        owners.set(definition, owner)
        owners.set(mounted, owner)
        const release = Reflect.apply(register, target, [mounted, options])
        caller.effect(() => () => { owner.active = false })
        return () => { owner.active = false; return release() }
      }
    } })
  }, { global: true })
  return () => { active = false; off() }
}
