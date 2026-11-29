/**
 * present-as — 在本模块覆盖的 Agent scope 挂载官方 Native/PTC 根注册表。
 * PTC 优先沿用宿主已提供的 run_code，只有缺少入口才尝试挂载。
 * PTC 运行时晚到通过动态注入等待，不回退 native，也不阻塞 native。
 */

import { bool, defineConfig, enumOf } from './fields.mjs'
import { capabilityAudience } from './agent-capability.mjs'
import { installRegistryRoots, mountProgramRoot, programEntryFor } from './tool-registry-root.mjs'
import { scopeOf } from '@deepseek-ai/dsh-scope'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'present-as'

/**
 * 根注册表选择走 `ctx.tools`。
 * `ptcRuntime` **刻意不进 inject**（官方同一取舍）：那样会让 `native` 行也被绑死在
 * 「部署里必须有 PTC 运行时」上，而它与运行时毫无关系。
 */
export const inject = ['tools']

/**
 * 配置契约：字段声明是白名单（未知键 = 打字错误）与逐字段归一化的单一来源
 * （导出供契约对拍测试使用）。`enabled` 未声明 = 关闭，组合源显式写 `enabled: true`。
 */
export const configContract = defineConfig({
  enabled: bool({ default: false }),
  mode: enumOf(['native', 'ptc'], { required: true }),
  mainMode: enumOf(['native', 'ptc']),
  subagentMode: enumOf(['native', 'ptc']),
})

/**
 * 把本 scope 的工具呈现声明成 `config.mode`。
 *
 * @param ctx - 本模块行的挂载作用域（Agent scope）上下文。
 * @param config - `mode` 为必填兼容默认；主/子覆盖独立、缺省继承 mode。
 * @param options - 配装方持有的 Agent；不从 Context 猜测会话身份。
 */
export async function apply(ctx, config, { agent } = {}) {
  // 校验入口：未知键 / enabled 非布尔 / mode 缺失或不在枚举内一律挂载期 fail loud。
  const source = configContract.parse(config, name)
  if (!source.enabled) return
  const mode = (capabilityAudience(agent) === 'subagent' ? source.subagentMode : source.mainMode) ?? source.mode
  if (mode === 'native') {
    await ctx.plugin(await import('@deepseek-ai/dsh-tool-registry-native'))
    return
  }
  ctx.effect(() => installRegistryRoots(ctx))
  const scope = agent ?? scopeOf(ctx)
  // 已有 PTC 入口优先于模块自带的默认根。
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
    // Root notifications are synchronous. Reconcile once after the host finishes its change.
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
