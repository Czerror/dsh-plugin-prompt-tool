import { bool, defineConfig, enumOf } from './fields.mjs'
import { capabilityAudience } from './agent-capability.mjs'
import { installRegistryRoots, mountProgramRoot, programEntryFor } from './tool-registry-root.mjs'
import { scopeOf } from '@deepseek-ai/dsh-scope'

export const name = 'present-as'

export const inject = ['tools']

export const configContract = defineConfig({
  enabled: bool({ default: false }),
  mode: enumOf(['native', 'ptc'], { required: true }),
  mainMode: enumOf(['native', 'ptc']),
  subagentMode: enumOf(['native', 'ptc']),
})

export async function apply(ctx, config, { agent } = {}) {
  const source = configContract.parse(config, name)
  if (!source.enabled) return
  const mode = (capabilityAudience(agent) === 'subagent' ? source.subagentMode : source.mainMode) ?? source.mode
  if (mode === 'native') {
    await ctx.plugin(await import('@deepseek-ai/dsh-tool-registry-native'))
    return
  }
  ctx.effect(() => installRegistryRoots(ctx))
  const scope = agent ?? scopeOf(ctx)
  let warnedPending = false
  if (programEntryFor(ctx.tools, scope) === undefined && ctx.get('ptcRuntime') === undefined) {
    warnedPending = true
    ctx.logger?.warn?.('present-as: 正在等待 ptcRuntime，当前 Agent 在此期间沿用已有的工具根')
  }
  const { PtcToolRegistry } = await import('@deepseek-ai/dsh-tool-registry-ptc')
  await ctx.inject(['tools', 'systemPrompt', 'ptcRuntime'], runtimeCtx => {
    const refresh = () => {
      if (programEntryFor(runtimeCtx.tools, scope) !== undefined) return
      if (mountProgramRoot(runtimeCtx, PtcToolRegistry) && warnedPending) {
        warnedPending = false
        runtimeCtx.logger.info('present-as: ptcRuntime 已就绪，声明 ptc')
      }
    }
    refresh()
    let active = true, queued = false
    runtimeCtx.effect(() => () => { active = false })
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
