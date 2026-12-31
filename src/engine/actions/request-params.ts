import type { Action, BindAction } from './shared.ts'
import { actionFailure, labelOf } from './shared.ts'
import { matchesAgentScope } from '../layers.ts'
import { assertLlmCallPatch, assertReplacePatch } from '../schema.ts'

const selectedFields = ['provider', 'model', 'reasoningEffort']

function sameParameter(value: unknown, expected: unknown) {
  return Object.is(value, expected) || Array.isArray(value) && Array.isArray(expected)
    && value.length === expected.length && value.every((item, index) => item === expected[index])
}

function applyAgentRequestParams(params: Pick<Action, 'patch' | 'unset' | 'replace'>, base: object) {
  const patch = params.patch ?? {}
  if (params.replace === true) return { ...patch }
  const merged = { ...base, ...patch }
  let result: Record<string, unknown> | undefined
  for (const [key, expected] of Object.entries(params.unset ?? {})) {
    if (!sameParameter(merged[key], expected)) continue
    result ??= { ...merged }
    delete result[key]
  }
  return result ?? merged
}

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
  assertReplacePatch(patch, action.replace, `${plugin}: ${label}.patch`)
  const params = { patch, unset, replace: action.replace }
  return (_ctx, { warnOnce, on, collect, take }) => collect(on('agent/request', async (payload, next, _frame, _replacements, observe) => {
    const base = await next()
    try {
      if (!matchesAgentScope(action, payload?.agent, payload)) return base
      const result = applyAgentRequestParams(params, base)
      const pinned = typeof base?.provider === 'string' && typeof base?.model === 'string'
      const skipped = pinned ? selectedFields.filter(key => !Object.is(result[key], base[key as keyof typeof base])) : []
      if (skipped.length > 0) {
        for (const key of skipped) {
          if (Object.hasOwn(base, key)) result[key] = base[key as keyof typeof base]
          else delete result[key]
        }
        const reason = `宿主已固定 ${skipped.join(', ')}，请在步骤准备或委派前选择模型。`
        warnOnce(`${plugin}: ${label}: ${reason}`)
        observe?.('unavailable', reason)
      }
      const keys = Object.keys(result)
      const changed = base == null || keys.length !== Object.keys(base).length
        || keys.some((key) => !Object.hasOwn(base, key) || !sameParameter(result[key], base[key as keyof typeof base]))
      if (!changed || !take(payload)) return base
      if (!skipped.length) observe?.('hit')
      return result
    } catch (error) {
      warnOnce(`${plugin}: request-params action ${label} failed: ${actionFailure(error)}`)
      observe?.('error', '请求参数修改失败')
      return base
    }
  }))
}
