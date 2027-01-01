import type { Action, BindAction } from './shared.ts'
import { actionFailure, labelOf, requireString } from './shared.ts'
import { pluginMessage } from '../layers.ts'

export function prepareAppendContext(action: Action, plugin: string): BindAction | undefined {
  const label = labelOf(action)
  const text = requireString(action.text, `${label}.text`, plugin)
  if (text.length === 0) return
  return (_ctx, { warnOnce, on, collect, take, ruleNotice }) => collect(on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    try {
      if (typeof action.match === 'function' && action.match(exec, result, decision) !== true) return decision
      if (decision?.kind !== 'accept') return decision
      const notice = pluginMessage(`action-${label}`, text, ruleNotice?.summary || '上下文提示', ruleNotice?.source)
      const updated = { ...decision, additionalContexts: [...(decision.additionalContexts ?? []), notice] }
      return take(exec) ? updated : decision
    } catch (error) {
      warnOnce(`${plugin}: append-context action ${label} failed, keeping the plain result: ${actionFailure(error)}`)
      return decision
    }
  }))
}
