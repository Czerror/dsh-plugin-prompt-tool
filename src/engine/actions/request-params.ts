import { isDeepStrictEqual } from 'node:util'
import { callConfigEquals, type LlmCallConfig } from '@deepseek-ai/dsh-llm'
import type { Action, BindAction } from './shared.ts'
import { actionFailure, labelOf } from './shared.ts'
import { matchesAgentScope } from '../layers.ts'
import { assertLlmCallPatch } from '../schema.ts'

const controls = ['temperature', 'maxTokens', 'stop']

export function prepareRequestParams(action: Action, plugin: string): BindAction | undefined {
  const label = labelOf(action)
  if (Object.hasOwn(action, 'maxTokens')) throw new TypeError(`${plugin}: ${label}.maxTokens was retired; patch.maxTokens is a persistent request control`)
  const { patch, unset } = action
  if (patch !== undefined) assertLlmCallPatch(patch, `action ${label}.patch`)
  if (unset !== undefined) assertLlmCallPatch(unset, `action ${label}.unset`)
  if (action.replace !== undefined && typeof action.replace !== 'boolean') {
    throw new TypeError(`${plugin}: ${label}.replace must be a boolean (省略 = false) — got ${JSON.stringify(action.replace)}`)
  }
  if (action.replace === true && unset !== undefined) {
    throw new TypeError(`${plugin}: ${label} cannot combine replace with unset — 整体替换没有可比较的下游值`)
  }
  const skipped = ['provider', 'model', 'reasoningEffort'].filter(key => patch?.[key] !== undefined || unset?.[key] !== undefined)
  return (_ctx, { warnOnce, on, collect, take }) => collect(on('agent/request', async (payload, next, _frame, _replacements, observe) => {
    const base = await next()
    try {
      if (!matchesAgentScope(action, payload?.agent, payload)) return base
      if (skipped.length > 0) {
        const reason = `宿主已固定 ${skipped.join(', ')}，请在步骤准备或委派前选择模型。`
        warnOnce(`${plugin}: ${label}: ${reason}`)
        observe?.('unavailable', reason)
      }
      const result: LlmCallConfig & Record<string, unknown> = { ...base }
      for (const key of controls) {
        if (patch?.[key] !== undefined) result[key] = patch[key]
        else if (action.replace) delete result[key]
        if (unset?.[key] !== undefined && isDeepStrictEqual(result[key], unset[key])) delete result[key]
      }
      if (callConfigEquals(base, result) || !take(payload)) return base
      if (!skipped.length) observe?.('hit')
      return result
    } catch (error) {
      warnOnce(`${plugin}: request-params action ${label} failed: ${actionFailure(error)}`)
      observe?.('error', '请求参数修改失败')
      return base
    }
  }))
}
