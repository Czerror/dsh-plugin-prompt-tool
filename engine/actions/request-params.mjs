import { labelOf } from './shared.mjs'
import { matchesAgentScope } from '../layers.mjs'
import { assertReplacePatch } from '../schema.mjs'

const selectedFields = ['provider', 'model', 'reasoningEffort']

function applyAgentRequestParams(params, base) {
  const patch = params.patch ?? {}
  if (params.replace === true) return { ...patch }
  const merged = { ...base, ...patch }
  let result
  for (const [key, expected] of Object.entries(params.unset ?? {})) {
    if (!Object.is(merged[key], expected)) continue
    result ??= { ...merged }
    delete result[key]
  }
  return result ?? merged
}

export function prepareRequestParams(action, plugin) {
  const label = labelOf(action)
  if (Object.hasOwn(action, 'maxTokens')) throw new TypeError(`${plugin}: ${label}.maxTokens was retired; patch.maxTokens is a persistent request control`)
  const patch = action.patch
  if (patch !== undefined && (patch === null || typeof patch !== 'object' || Array.isArray(patch))) {
    throw new TypeError(`${plugin}: ${label}.patch must be an object`)
  }
  const unset = action.unset
  if (unset !== undefined && (unset === null || typeof unset !== 'object' || Array.isArray(unset))) {
    throw new TypeError(`${plugin}: ${label}.unset must be an object of { key: expectedValue }`)
  }
  if (action.replace !== undefined && typeof action.replace !== 'boolean') {
    throw new TypeError(`${plugin}: ${label}.replace must be a boolean (省略 = false) — got ${JSON.stringify(action.replace)}`)
  }
  if (action.replace === true && unset !== undefined) {
    throw new TypeError(`${plugin}: ${label} cannot combine replace with unset — 整体替换没有可比较的下游值`)
  }
  assertReplacePatch(patch, action.replace, `${plugin}: ${label}.patch`)
  const params = { ...(patch !== undefined ? { patch } : {}), ...(unset !== undefined ? { unset } : {}), ...(action.replace === true ? { replace: true } : {}) }
  return (_ctx, { warnOnce, on, collect, take }) => collect(on('agent/request', async (payload, next, _frame, _replacements, observe) => {
    const base = await next()
    try {
      if (!matchesAgentScope(action, payload?.agent, payload)) return base
      const result = applyAgentRequestParams(params, base)
      const pinned = typeof base?.provider === 'string' && typeof base?.model === 'string'
      const skipped = pinned ? selectedFields.filter(key => !Object.is(result[key], base[key])) : []
      if (skipped.length > 0) {
        for (const key of skipped) {
          if (Object.hasOwn(base, key)) result[key] = base[key]
          else delete result[key]
        }
        const reason = `宿主已固定 ${skipped.join(', ')}，请在步骤准备或委派前选择模型。`
        warnOnce(`${plugin}: ${label}: ${reason}`)
        observe?.('unavailable', reason)
      }
      const keys = Object.keys(result)
      const changed = base == null || keys.length !== Object.keys(base).length
        || keys.some((key) => !Object.hasOwn(base, key) || !Object.is(result[key], base[key]))
      if (!changed || !take(payload)) return base
      if (!skipped.length) observe?.('hit')
      return result
    } catch (error) {
      warnOnce(`${plugin}: request-params action ${label} failed: ${String(error?.message ?? error)}`)
      observe?.('error', '请求参数修改失败')
      return base
    }
  }))
}
