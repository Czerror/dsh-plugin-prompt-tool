import type { Action, BindAction } from './shared.ts'
import { intercept } from '../execution/waterfall.ts'
import { actionFailure, labelOf } from './shared.ts'
import { subjectOf } from '../conditions/subject.ts'

async function* replacedStream(text: string) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
}

export function prepareStreamOutput(action: Action, plugin: string): BindAction | undefined {
  const label = labelOf(action)
  const mode = action.mode ?? 'pass'
  if (!['pass', 'replace'].includes(mode)) throw new TypeError(`${plugin}: ${label}.mode must be pass or replace`)
  if (action.text !== undefined && typeof action.text !== 'string') throw new TypeError(`${plugin}: ${label}.text must be a string`)
  const text = action.text ?? ''
  return (ctx, { on, collect, take, warnOnce }) => collect(on('llm/stream', intercept<[import('@deepseek-ai/dsh-llm').GenerateOptions], AsyncIterable<unknown>>((options: import('@deepseek-ai/dsh-llm').GenerateOptions) => {
    if (options?.purpose !== undefined || mode !== 'replace' || text.length === 0) return
    try {
      const agent = subjectOf('llm/stream', [options], warnOnce, ctx).agent
      if (take({ agent })) return { stop: replacedStream(text) }
    } catch (error) {
      warnOnce(`${plugin}: stream-output action ${label} failed: ${actionFailure(error)}`)
    }
  })))
}
