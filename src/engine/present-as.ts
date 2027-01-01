import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { bool, defineConfig, enumOf } from './fields.ts'
import { TOOL_PRESENTATION_MODES } from './capabilities/options.ts'
import { capabilityAudience } from './agent-capability.ts'
import { includeNativeProgram, installRegistryRoots, mountProgramRoot, programEntryFor } from './tool-registry-root.ts'
import { hasToolStepAssembly } from './tool-step-assembly.ts'
import { programRootFor } from './tool-scope.ts'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { settleOptionalFiber } from '../internal/settle-optional-fiber.ts'

export const name = 'present-as'

export const inject = ['tools']

export const configContract = defineConfig({
  enabled: bool({ default: false }),
  mode: enumOf(TOOL_PRESENTATION_MODES, { required: true }),
  mainMode: enumOf(TOOL_PRESENTATION_MODES),
  subagentMode: enumOf(TOOL_PRESENTATION_MODES),
})

type Report = (state: 'waiting' | 'conflict' | 'inherited' | 'disabled' | 'mounted', detail?: string) => void

function observeRoots(ctx: Context, refresh: () => void) {
  let active = true, queued = false
  ctx.effect(() => () => { active = false })
  ctx.on('tools/change', () => {
    if (queued) return
    queued = true
    queueMicrotask(() => {
      queued = false
      if (!active) return
      try { refresh() }
      catch (error) { ctx.logger.warn('present-as: 工具根更新失败：%s', (error as { message?: unknown } | null)?.message ?? error) }
    })
  }, { global: true })
  refresh()
}

function rootEntry(ctx: Context, scope?: object) {
  try { return ctx.tools.get('run_code', scope) ?? 'native' }
  catch (error) {
    if ((error as { code?: unknown } | null)?.code !== 'TOOL_REGISTRY_UNAVAILABLE') throw error
    return 'waiting'
  }
}

function observeInheritedRoot(ctx: Context, scope: object | undefined, mode: string, report?: Report) {
  if (!report) return
  let previous: ToolDefinition | 'native' | 'waiting' | undefined
  observeRoots(ctx, () => {
    const current = rootEntry(ctx, scope)
    if (previous === current) return
    previous = current
    if (current === 'waiting') return report('waiting', '继承的工具根已卸载，等待宿主重新选择工具根')
    const selected = current === 'native' ? 'native' : 'ptc'
    if (selected !== mode) return report('conflict', '宿主当前工具根与声明的呈现方式不一致')
    report('inherited', selected === 'ptc' && !programRootFor(ctx.tools, scope) ? '现有 PTC 根未公开工具绑定' : undefined)
  })
}

export async function apply(ctx: Context, config: unknown, { agent, report }: { agent?: Agent; report?: Report } = {}) {
  const source = configContract.parse(config, name)
  if (!source.enabled) return void report?.('disabled')
  const mode = (capabilityAudience(agent) === 'subagent' ? source.subagentMode : source.mainMode) ?? source.mode
  const scope = agent ?? scopeOf(ctx)
  const installed = () => report?.('mounted', '宿主在当前工具根卸载后暂停工具调用，恢复时请显式选择 Native 或 PTC。')
  if (mode === 'native') {
    try {
      const selected = ctx.tools.get('run_code', scope)
      if (selected === undefined) return observeInheritedRoot(ctx, scope, mode, report)
      if (!programRootFor(ctx.tools, scope)) return void report?.('conflict', '已有 PTC 根未公开绑定，无法安全切换到 Native')
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== 'TOOL_REGISTRY_UNAVAILABLE') throw error
    }
    const { NativeToolRegistry } = await import('@deepseek-ai/dsh-tool-registry-native')
    try { ctx.tools.setRoot(new NativeToolRegistry()) }
    catch (error) {
      if ((error as { message?: unknown } | null)?.message !== 'Only one root tool registry may be installed in each scope') throw error
      return void report?.('conflict', '当前作用域已有工具根，请先在宿主移除冲突配置')
    }
    installed()
    return
  }
  ctx.effect(() => installRegistryRoots(ctx))
  if (programEntryFor(ctx.tools, scope) !== undefined) {
    return observeInheritedRoot(ctx, scope, mode, report)
  }
  if (ctx.get('ptcRuntime') === undefined) {
    report?.('waiting', '等待宿主提供 ptcRuntime')
    ctx.logger?.warn?.('present-as: 正在等待 ptcRuntime，当前 Agent 在此期间沿用已有的工具根')
  }
  const { PtcToolRegistry } = await import('@deepseek-ai/dsh-tool-registry-ptc')
  const runtime = ctx.inject(['tools', 'systemPrompt', 'ptcRuntime'], runtimeCtx => {
    let native: ReturnType<typeof includeNativeProgram> | undefined
    observeRoots(runtimeCtx, () => {
      const current = rootEntry(runtimeCtx, scope)
      if (native) {
        if (current === native.entry || current === 'native') return
        native.dispose()
        native = undefined
      }
      if (current === 'native' && agent && hasToolStepAssembly(runtimeCtx, agent)) {
        native = includeNativeProgram(runtimeCtx, agent, PtcToolRegistry)
        if (rootEntry(runtimeCtx, scope) === native.entry) report?.('mounted')
        else report?.('conflict', '当前工具根未允许 run_code，沿用宿主的工具限制')
        return
      }
      if (current !== 'native' && current !== 'waiting') return
      if (mountProgramRoot(runtimeCtx, PtcToolRegistry)) installed()
      else report?.('conflict', '当前作用域已有工具根，请先在宿主移除冲突配置')
    })
    runtimeCtx.effect(() => () => {
      if (!ctx.fiber.isDisposed) report?.('waiting', '等待宿主恢复 ptcRuntime 或显式重选 Native')
    })
  })
  await settleOptionalFiber(runtime)
}
