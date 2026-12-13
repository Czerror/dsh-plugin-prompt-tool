import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import type { Context, Fiber, Plugin } from '@deepseek-ai/cordis'
import { scopeChainOf, scopeOf } from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-tools'
import { resolveHostPackage } from '../../../engine/host-package.mjs'
import { toolScopeSnapshot } from '../../../engine/tool-scope.mjs'
import type { CapabilityDeclaration, CapabilityDefinition, CapabilityMode } from '../../shared/capabilities/catalog.ts'
import type { CapabilityMount, CapabilityState, PreparedCapability } from './prepare-providers.ts'

export const MODEL_DISCOVERY_TOOL = 'list_subagent_models'

const switches = new Map([
  ['official.filesystem', { read: 'read', read_image: 'readImage', write: 'write', edit: 'edit', apply_patch: 'applyPatch' }],
  ['official.web', { web_search: 'search', web_fetch: 'fetch' }],
])

function driverConfig(use: string, names: string[], options: Record<string, unknown>): Record<string, unknown> {
  const fields = switches.get(use)
  if (fields) return { ...options, ...Object.fromEntries(Object.entries(fields).map(([name, key]) => [key, names.includes(name)])) }
  if (use === 'official.todo') return { allowParallelInProgress: true, ...options }
  if (use === 'official.search') return { sampleOverCapGlobResults: false, ...options }
  if (use === 'official.subagent') return { provider: 'spawn', toolName: 'subagent', ...options }
  if (use === 'official.subagent-fork') return { provider: 'fork', toolName: 'subagent_fork', ...options }
  return { ...options }
}

function resolveOfficial(name: string): string | undefined {
  try { return resolveHostPackage(name) } catch {}
  for (const owner of ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-workspace-changes', '@deepseek-ai/dsh-agent-loop']) {
    try { return createRequire(resolveHostPackage(owner)).resolve(name) } catch {}
  }
}

function activationReason(use: string, missing: string[], config: Record<string, unknown>): string {
  if (missing.includes('read_image')) return '等待宿主提供 attachments'
  if (use === 'official.schedule') return '等待宿主提供 schedule'
  if (use === 'official.document') return '等待当前 Agent 通过官方技能激活文档工具'
  if (use === 'official.agent-team') return '等待宿主为当前 Agent 启用团队'
  if (use === 'official.web') return '等待当前模型路由的网页提供者就绪 ' + missing.join('、')
  if (config.provider) return '等待宿主激活委派提供者 ' + String(config.provider)
  return '等待宿主激活工具 ' + missing.join('、')
}

export function visibleTools(tools: Context['tools'], scope?: object) {
  try { return toolScopeSnapshot(tools, scope) }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'TOOL_REGISTRY_UNAVAILABLE') return undefined
    throw error
  }
}

async function mountOfficial(ctx: Context, definition: CapabilityDefinition, names: string[],
  mode: CapabilityMode, optionsProvided: boolean, config: Record<string, unknown>, { agent, report: notify, observeVisibility }: CapabilityMount): Promise<void> {
  let state: CapabilityState | undefined
  let detail: string | undefined
  const report: CapabilityMount['report'] = (next, reason) => {
    if (state === next && detail === reason) return
    state = next
    detail = reason
    notify(next, reason)
  }
  if (mode === 'disable') return report('disabled')
  const dynamic = ['official.web', 'official.document', 'official.agent-team'].includes(definition.use)
  const checkVisibility = (mounted: boolean, snapshot: ReturnType<typeof visibleTools>, sharingDiscovery = false): boolean => {
    if (!names.length) return !mounted
    if (!snapshot) {
      report('waiting', '等待宿主选择 Native 或 PTC 工具根')
      return false
    }
    if (!snapshot.complete) {
      report('unavailable', '宿主未公开当前 PTC 绑定，无法确认工具归属')
      return false
    }
    const present = snapshot.visible.filter(tool => names.includes(tool.name))
    if (mounted) {
      const missing = names.filter(name => !present.some(tool => tool.name === name))
      if (!missing.length) report('mounted')
      else report('waiting', activationReason(definition.use, missing, config))
      return false
    }
    if (present.length === names.length) {
      const subagent = present.find(tool => tool.name === 'subagent' || tool.name === 'subagent_fork')
      if (subagent && config.modelSelection === true && !Object.hasOwn(subagent.parameters.properties ?? {}, 'model')) {
        report('conflict', '已有委派工具未开放选模，无法覆盖宿主声明')
      } else if (mode === 'override') report('conflict', '已有同名工具，无法安全替换宿主注册')
      else report('inherited', optionsProvided ? '沿用宿主已注册工具的配置，with 仅在补齐工具时应用' : undefined)
      return false
    }
    if (mode === 'inherit') {
      report('waiting', '当前预设尚未提供所需工具')
      return false
    }
    if (sharingDiscovery && present.length === 1 && present[0]!.name === MODEL_DISCOVERY_TOOL) return true
    if (present.length) {
      report('conflict', '当前预设仅提供部分工具，不能重复装配同名工具')
      return false
    }
    return true
  }
  const pkg = definition.package!
  const observeOnly = () => {
    const refresh = (snapshot: ReturnType<typeof visibleTools>) => {
      if (checkVisibility(false, snapshot)) report('unavailable', '宿主未安装 ' + pkg)
    }
    if (dynamic) observeVisibility?.(refresh)
    if (names.length) ctx.on('tools/change', () => refresh(visibleTools(ctx.tools, agent)), { global: true })
    refresh(names.length ? visibleTools(ctx.tools, agent) : undefined)
  }
  if (mode === 'inherit' && names.length) return observeOnly()
  const needed = (sharingDiscovery = false) => checkVisibility(false, names.length ? visibleTools(ctx.tools, agent) : undefined, sharingDiscovery)
  const parentProvides = (sharingDiscovery: boolean) => [...scopeChainOf(agent).slice(1), undefined].some(parent => {
    const inherited = visibleTools(ctx.tools, parent)
    return inherited && (!inherited.complete || inherited.visible.some(tool =>
      names.includes(tool.name) && (!sharingDiscovery || tool.name !== MODEL_DISCOVERY_TOOL)))
  })

  const file = resolveOfficial(pkg)
  if (!file) return observeOnly()
  const driver = await import(pathToFileURL(file).href) as Plugin & { inject: string[]; apply: unknown }
  const required = [...driver.inject]
  const missing = required.filter(name => ctx.get(name) === undefined)
  if (missing.length && needed()) report('waiting', '等待宿主提供 ' + missing.join('、'))
  let mounted: Fiber | undefined
  if (dynamic) observeVisibility?.(snapshot => {
    if (checkVisibility(mounted !== undefined, snapshot) && state === 'inherited') {
      report('waiting', activationReason(definition.use, names, config))
    }
  })
  const ready = ctx.inject(required, async scope => {
    let active = true, installing = false
    let usingSharedDiscovery = false
    const install = async (): Promise<void> => {
      if (!active || installing) return
      const scopes = [...scopeChainOf(agent), undefined]
      const peers = [...(ctx.registry.get(driver)?.fibers ?? [])].filter(fiber =>
        fiber !== mounted && fiber.uid !== null && scopes.includes(scopeOf(fiber.ctx)))
      const sharingDiscovery = config.modelDiscovery === true && peers.some(fiber =>
        (fiber.effectiveConfig ?? fiber.config)?.modelDiscovery === true)
      const loaded = peers.find(fiber => {
        const current = (fiber.effectiveConfig ?? fiber.config) as Record<string, unknown>
        if (config.toolName) return (current.toolName ?? 'subagent') === config.toolName
        const keys = switches.get(definition.use)
        if (keys) return Object.entries(keys).some(([name, key]) => names.includes(name) && current[key] === true)
        return true
      })
      if (mounted) {
        if (!loaded && sharingDiscovery === usingSharedDiscovery && (!names.length || !parentProvides(sharingDiscovery))) {
          if (names.length) checkVisibility(true, visibleTools(ctx.tools, agent))
          else report('mounted')
          return
        }
        installing = true
        try { await mounted.dispose() } finally { mounted = undefined; installing = false }
        return install()
      }
      if (!needed(sharingDiscovery)) return
      if (names.length && !(dynamic && loaded) && parentProvides(sharingDiscovery)) {
        return report('conflict', '上级工具目录不完整或已有当前作用域不可见的同名工具')
      }
      if (loaded) {
        if (!names.length && loaded.state !== 2) report('waiting', '等待宿主完成 ' + pkg + ' 初始化')
        else if (!names.length) report(mode === 'override' ? 'conflict' : 'inherited')
        else report('waiting', activationReason(definition.use, names, config))
        return
      }
      if (mode === 'inherit') return report('waiting', '当前预设尚未提供所需能力')
      installing = true
      try {
        const owner = await scope.plugin(driver, sharingDiscovery ? { ...config, modelDiscovery: false } : config)
        if (!active) return
        mounted = owner
        usingSharedDiscovery = sharingDiscovery
      } finally { installing = false }
      return install()
    }
    const refresh = () => {
      void install().catch(error => {
        if (active) report('unavailable', String(error.message ?? error))
      })
    }
    scope.on('tools/change', refresh, { global: true })
    scope.on('internal/status', fiber => {
      if (fiber === mounted || fiber.runtime?.callback !== driver.apply) return
      const owner = scopeOf(fiber.ctx)
      if (owner === undefined || scopeChainOf(agent).includes(owner)) queueMicrotask(refresh)
    }, { global: true })
    scope.effect(() => () => {
      active = false
      mounted = undefined
      if (ctx.fiber.uid !== null) report('waiting', '等待宿主恢复 ' + required.join('、'))
    })
    await install()
  })
  if (!missing.length) await ready
}

export function prepareOfficial(definition: CapabilityDefinition, declaration: CapabilityDeclaration): PreparedCapability[] {
  const { use, mode = 'ensure', audience } = declaration
  const options = declaration.with ?? {}
  const optionsProvided = Object.keys(options).length > 0
  const names = [...(declaration.tools ?? definition.tools)]
  if (options.modelDiscovery === true) names.push(MODEL_DISCOVERY_TOOL)
  if (options.interrupt === false) names.splice(names.indexOf('interrupt_agent'), 1)
  const groups = definition.selectable ? names.map(name => [name]) : [names]
  return groups.map(tools => ({
    id: definition.selectable ? use + ':' + tools[0] : use,
    use, tools, mode, audience, services: mode === 'disable' || !tools.length ? [] : ['tools'], shared: true,
    config: driverConfig(use, tools, options),
    apply: (ctx, config, mount) => mountOfficial(ctx, definition, tools, mode, optionsProvided, config, mount),
  }))
}
