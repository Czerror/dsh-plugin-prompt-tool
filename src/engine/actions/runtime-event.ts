import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Action, BindAction } from './shared.ts'
import { isEventInjection } from '../../shared/rules.ts'
import { pluginMessage } from '../layers.ts'
import { actionFailure, labelOf, requireString } from './shared.ts'

export function eventLimit(action: Action) {
  // 下一步通知会继续当前轮；没有显式限额时也不能无限触发自身。
  if (action.maxPerTurn === undefined && isEventInjection(action.kind)) return 1
  return action.maxPerTurn
}

export function prepareRuntimeEvent(action: Action, plugin: string): BindAction {
  const label = labelOf(action)
  if (Object.hasOwn(action, 'action')) throw new TypeError(`${plugin}: ${label} does not support action`)
  const text = requireString(action.text, `${label}.text`, plugin)
  if (!text.trim()) throw new TypeError(`${plugin}: ${label}.text must be non-empty`)

  return (ctx, { on, collect, agent, take, warnOnce, ruleNotice }) => {
    let active = true
    collect(() => { active = false })
    const inject = (target?: Agent) => {
      if (!active || !target || (agent && agent !== target)) return
      try {
        if (take(target)) target.inject(pluginMessage(label, text, ruleNotice?.summary || '上下文提示', ruleNotice?.source))
      } catch (error) {
        warnOnce(`${plugin}: ${action.kind} action ${label} failed: ${actionFailure(error)}`)
      }
    }
    switch (action.kind) {
      case 'request-finish-inject':
        return collect(on('agent/request-finish', async (payload, next) => {
          const decision = await next()
          // 失败后待处理消息会启动新轮，绕过每轮限次。
          if (!decision && !payload.signal.aborted && payload.reason.kind !== 'error' && payload.reason.kind !== 'aborted') inject(payload.agent)
          return decision
        }))
      case 'tool-settled-inject':
        return collect(on('tools/result', exec => { if (!exec.signal.aborted) inject(exec.agent) }))
      case 'ptc-state-lost-inject':
        return collect(on('ptc-runtime/state-lost', ({ owner }) => {
          inject(agent ?? ctx.get('agents')?.list().find(item => item === owner))
        }))
      case 'ptc-dispatch-log-replace':
        return collect(on('tools/ptc-dispatch-log', async (dispatch, next) => {
          const content = await next()
          if (!active || content !== dispatch.content || !take(dispatch)) return content
          return [{ type: 'text', text }]
        }))
    }
  }
}
