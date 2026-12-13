import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import type { Context, Plugin } from '@deepseek-ai/cordis'
import { scopeChainOf, scopeOf } from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-tools'
import { resolveHostPackage } from '../../../engine/host-package.mjs'
import { toolScopeSnapshot } from '../../../engine/tool-scope.mjs'
import type { CapabilityDeclaration, CapabilityDefinition, CapabilityMode } from '../../shared/capabilities/catalog.ts'
import type { CapabilityMount, CapabilityState, PreparedCapability } from './assemble.ts'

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

function resolveOfficial(name: string): string {
  try { return resolveHostPackage(name) }
  catch {
    const require = createRequire(import.meta.url)
    return createRequire(require.resolve('@deepseek-ai/dsh-agent-loop')).resolve(name)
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

async function mountOfficial(ctx: Context, definition: CapabilityDefinition, names: string[],
  mode: CapabilityMode, optionsProvided: boolean, config: Record<string, unknown>, { agent, report: notify }: CapabilityMount): Promise<void> {
  let state: CapabilityState | undefined
  let detail: string | undefined
  const report: CapabilityMount['report'] = (next, reason) => {
    if (state === next && detail === reason) return
    state = next
    detail = reason
    notify(next, reason)
  }
  if (mode === 'disable') return report('disabled')
  const scopes = [...scopeChainOf(agent), undefined]
  const existing = (scope?: object) => {
    try { return toolScopeSnapshot(ctx.tools, scope) }
    catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'TOOL_REGISTRY_UNAVAILABLE') return undefined
      throw error
    }
  }
  const needed = (mounted: boolean): boolean => {
    if (!names.length) return !mounted
    const snapshot = existing(agent)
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
    if (present.length) {
      report('conflict', '当前预设仅提供部分工具，不能重复装配同名工具')
      return false
    }
    for (const parent of scopes.slice(1)) {
      const inherited = existing(parent)
      if (inherited && (!inherited.complete || inherited.visible.some(tool => names.includes(tool.name)))) {
        report('conflict', '上级工具目录不完整或已有当前作用域不可见的同名工具')
        return false
      }
    }
    return true
  }

  const pkg = definition.package!
  let file: string
  try { file = resolveOfficial(pkg) }
  catch {
    if (needed(false)) report('unavailable', '宿主未安装 ' + pkg)
    return
  }
  const driver = await import(pathToFileURL(file).href) as Plugin & { inject: string[]; apply: unknown }
  const required = [...driver.inject]
  const missing = required.filter(name => ctx.get(name) === undefined)
  if (missing.length && needed(false)) report('waiting', '等待宿主提供 ' + missing.join('、'))
  const ready = ctx.inject(required, async scope => {
    let mounted = false, active = true, installing = false
    const install = async () => {
      if (!active || installing || !needed(mounted)) return
      const loaded = [...(ctx.registry.get(driver)?.fibers ?? [])].find(fiber => {
        if (fiber.uid === null || !scopes.includes(scopeOf(fiber.ctx))) return false
        const current = (fiber.effectiveConfig ?? fiber.config) as Record<string, unknown>
        if (config.toolName) return current.toolName === config.toolName
        const keys = switches.get(definition.use)
        if (keys) return Object.entries(keys).some(([name, key]) => names.includes(name) && current[key] === true)
        return true
      })
      if (loaded) {
        if (!names.length && loaded.state !== 2) report('waiting', '等待宿主完成 ' + pkg + ' 初始化')
        else if (!names.length) report(mode === 'override' ? 'conflict' : 'inherited')
        else report('waiting', activationReason(definition.use, names, config))
        return
      }
      if (mode === 'inherit') return report('waiting', '当前预设尚未提供所需能力')
      installing = true
      try {
        await scope.plugin(driver, config)
        if (!active) return
        mounted = true
        if (names.length) needed(true)
        else report('mounted')
      } finally { installing = false }
    }
    const refresh = () => {
      void install().catch(error => {
        if (active) report('unavailable', String(error.message ?? error))
      })
    }
    if (names.length) scope.on('tools/change', refresh, { global: true })
    else scope.on('internal/status', fiber => {
      if (fiber.runtime?.callback === driver.apply && scopes.includes(scopeOf(fiber.ctx))) queueMicrotask(refresh)
    }, { global: true })
    scope.effect(() => () => {
      active = false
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
  if (options.modelDiscovery === true) names.push('list_subagent_models')
  if (options.interrupt === false) names.splice(names.indexOf('interrupt_agent'), 1)
  const groups = definition.selectable ? names.map(name => [name]) : [names]
  return groups.map(tools => ({
    id: definition.selectable ? use + ':' + tools[0] : use,
    use, tools, mode, audience, services: mode === 'disable' || !tools.length ? [] : ['tools'], shared: true,
    config: driverConfig(use, tools, options),
    apply: (ctx, config, mount) => mountOfficial(ctx, definition, tools, mode, optionsProvided, config, mount),
  }))
}
