import type { Action, BindAction } from './shared.ts'
import { labelOf } from './shared.ts'

const hasText = (value: unknown) => typeof value === 'string' && value.trim().length > 0

export function prepareInstructionPolicy(action: Action, plugin: string): BindAction | undefined {
  const label = labelOf(action)
  if (action.fileIds !== undefined && (!Array.isArray(action.fileIds) || action.fileIds.some(fileId => !hasText(fileId)))) {
    throw new TypeError(`${plugin}: ${label}.fileIds must be a string array`)
  }
  if (action.intro !== undefined && action.intro !== '' && !hasText(action.intro)) {
    throw new TypeError(`${plugin}: ${label}.intro must be a non-blank string or ""`)
  }
  action.fileIds = [...new Set((action.fileIds ?? []).map(fileId => fileId.trim()))]
  return (_ctx, { on, collect }) => collect(on('agent/pre-step', async (_payload, next) => next()))
}
