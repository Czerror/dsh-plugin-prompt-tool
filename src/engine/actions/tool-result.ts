import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { ResultTextEdit } from '../result-text.ts'
import type { Action, BindAction } from './shared.ts'
import { interceptAsync } from '../execution/waterfall.ts'
import { actionFailure, labelOf } from './shared.ts'
import { editResultText, validateResultTextEdits } from '../result-text.ts'
import { resultTextOwners } from '../result-text-owners.ts'

export function prepareToolResult(action: Action, plugin: string): BindAction | undefined {
  const label = labelOf(action)
  const mode = action.action ?? 'accept'
  if (!['accept', 'replace', 'block', 'edit-text'].includes(mode)) {
    throw new TypeError(`${plugin}: ${label}.action must be one of accept, replace, block, edit-text`)
  }
  if (mode === 'edit-text') {
    validateResultTextEdits(action.edits, plugin)
    if (action.waterfallPosition !== undefined && action.waterfallPosition !== 'default') {
      throw new TypeError(`${plugin}: ${label} edit-text does not support waterfallPosition; it uses snapshotted result-content slots`)
    }
  }
  else if (action.edits !== undefined) throw new TypeError(`${plugin}: ${label}.edits requires action edit-text`)
  if (action.text !== undefined && typeof action.text !== 'string') {
    throw new TypeError(`${plugin}: ${label}.text must be a string`)
  }
  const text = typeof action.text === 'string' ? action.text : ''
  return (_ctx, { warnOnce, on, collect, take }) => {
    const plan = { edits: action.edits as ResultTextEdit[], plugin, warnOnce, take }
    const handler = interceptAsync<[ToolExecution, ToolExecutionResult], PostToolDecision>((exec, result) => {
      if (mode === 'accept') return
      if (mode === 'edit-text') {
        if (resultTextOwners.handled.has(exec)) return
        return { after: async pending => {
          const decision = await pending
          try { return editResultText(exec, result, decision, [plan]) }
          catch (error) {
            warnOnce(`${plugin}: tool-result action ${label} failed: ${actionFailure(error)}`)
            return decision
          }
        } }
      }
      try {
        if (mode === 'replace' && text.length > 0 && take(exec)) {
          return { stop: { kind: 'accept', content: [{ type: 'text', text }] } }
        }
        if (mode === 'block' && take(exec)) {
          return { stop: { kind: 'block', feedback: [{ type: 'text', text: text || `${label}: blocked by action` }] } }
        }
      } catch (error) {
        warnOnce(`${plugin}: tool-result action ${label} failed: ${actionFailure(error)}`)
      }
    })
    if (mode === 'edit-text') Object.assign(handler, { resultTextPlan: plan })
    return collect(on('tools/post-execute', handler))
  }
}
