import { bool, defineConfig, enumOf } from './fields.mjs'
import { capabilityAudience } from './agent-capability.mjs'
import { installRegistryRoots, mountProgramRoot, programEntryFor } from './tool-registry-root.mjs'
import { programRootFor } from './tool-scope.mjs'
import { scopeOf } from '@deepseek-ai/dsh-scope'

export const name = 'present-as'

export const inject = ['tools']

export const configContract = defineConfig({
  enabled: bool({ default: false }),
  mode: enumOf(['native', 'ptc'], { required: true }),
  mainMode: enumOf(['native', 'ptc']),
  subagentMode: enumOf(['native', 'ptc']),
})

export async function apply(ctx, config, { agent, report } = {}) {
  const source = configContract.parse(config, name)
  if (!source.enabled) return void report?.('disabled')
  const mode = (capabilityAudience(agent) === 'subagent' ? source.subagentMode : source.mainMode) ?? source.mode
  const scope = agent ?? scopeOf(ctx)
  const installed = () => report?.('mounted', '宿主在当前工具根卸载后暂停工具调用，恢复时请显式选择 Native 或 PTC。')
  if (mode === 'native') {
    try {
      const selected = ctx.tools.get('run_code', scope)
      if (selected === undefined) return void report?.('inherited')
      if (!programRootFor(ctx.tools, scope)) return void report?.('conflict', '已有 PTC 根未公开绑定，无法安全切换到 Native')
    } catch (error) {
      if (error?.code !== 'TOOL_REGISTRY_UNAVAILABLE') throw error
    }
    const { NativeToolRegistry } = await import('@deepseek-ai/dsh-tool-registry-native')
    try { ctx.tools.setRoot(new NativeToolRegistry()) }
    catch (error) {
      if (error?.message !== 'Only one root tool registry may be installed in each scope') throw error
      return void report?.('conflict', '当前作用域已有工具根，请先在宿主移除冲突配置')
    }
    installed()
    return
  }
  ctx.effect(() => installRegistryRoots(ctx))
  if (programEntryFor(ctx.tools, scope) !== undefined) {
    return void report?.('inherited', programRootFor(ctx.tools, scope) ? undefined : '现有 PTC 根未公开工具绑定')
  }
  if (ctx.get('ptcRuntime') === undefined) {
    report?.('waiting', '等待宿主提供 ptcRuntime')
    ctx.logger?.warn?.('present-as: 正在等待 ptcRuntime，当前 Agent 在此期间沿用已有的工具根')
  }
  const { PtcToolRegistry } = await import('@deepseek-ai/dsh-tool-registry-ptc')
  await ctx.inject(['tools', 'systemPrompt', 'ptcRuntime'], runtimeCtx => {
    const refresh = () => {
      if (programEntryFor(runtimeCtx.tools, scope) !== undefined) return
      if (mountProgramRoot(runtimeCtx, PtcToolRegistry)) installed()
      else report?.('conflict', '当前作用域已有工具根，请先在宿主移除冲突配置')
    }
    refresh()
    let active = true, queued = false
    runtimeCtx.effect(() => () => {
      active = false
      if (ctx.fiber.uid !== null) report?.('waiting', '等待宿主恢复 ptcRuntime 或显式重选 Native')
    })
    runtimeCtx.on('tools/change', () => {
      if (queued) return
      queued = true
      queueMicrotask(() => {
        queued = false
        if (!active) return
        try { refresh() }
        catch (error) { runtimeCtx.logger.warn('present-as: PTC 根更新失败：%s', error?.message ?? error) }
      })
    }, { global: true })
  })
}
