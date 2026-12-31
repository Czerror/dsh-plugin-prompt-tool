import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Action, BindAction } from './shared.ts'
import { pluginMessage } from '../layers.ts'
import { actionFailure, labelOf, requireString } from './shared.ts'

export function eventLimit(action: Action) {
  // 下一步通知会继续当前轮；没有显式限额时也不能无限触发自身。
  if (action.action === 'inject' && action.maxPerTurn === undefined) return 1
  return action.maxPerTurn
}

export function prepareRuntimeEvent(action: Action, plugin: string): BindAction {
  const label = labelOf(action)
  const effect = action.kind === 'ptc-dispatch-log' ? 'replace-log' : 'inject'
  // 旧版省略 action 等同仅观察，不能把已有文本自动用于执行。
  if (action.action !== effect) throw new TypeError(`${plugin}: ${label}.action must be ${effect}`)
  const text = requireString(action.text, `${label}.text`, plugin)
  if (!text.trim()) throw new TypeError(`${plugin}: ${label}.text must be non-empty`)

  return (ctx, { on, collect, agent, take, warnOnce }) => {
    let active = true
    collect(() => { active = false })
    const inject = (target?: Agent) => {
      if (!active || !target || (agent && agent !== target)) return
      try {
        if (take(target)) target.inject(pluginMessage(label, text, `${action.kind} ${label}`))
      } catch (error) {
        warnOnce(`${plugin}: ${action.kind} action ${label} failed: ${actionFailure(error)}`)
      }
    }
    switch (action.kind) {
      case 'request-finish':
        return collect(on('agent/request-finish', async (payload, next) => {
          const decision = await next()
          // 失败后待处理消息会启动新轮，绕过每轮限次。
          if (!decision && !payload.signal.aborted && payload.reason.kind !== 'error' && payload.reason.kind !== 'aborted') inject(payload.agent)
          return decision
        }))
      case 'tool-settled':
        return collect(on('tools/result', exec => { if (!exec.signal.aborted) inject(exec.agent) }))
      case 'ptc-state-lost':
        return collect(on('ptc-runtime/state-lost', ({ owner }) => {
          inject(agent ?? ctx.get('agents')?.list().find(item => item === owner))
        }))
      case 'ptc-dispatch-log':
        return collect(on('tools/ptc-dispatch-log', async (dispatch, next) => {
          const content = await next()
          if (!active || content !== dispatch.content || !take(dispatch)) return content
          return [{ type: 'text', text }]
        }))
    }
  }
}
