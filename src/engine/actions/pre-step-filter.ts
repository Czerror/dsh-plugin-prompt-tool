import type { Action, BindAction } from './shared.ts'
import { actionFailure, NAME_LIST, labelOf } from './shared.ts'
import { isPluginKind, pluginIdentityOf } from '../delivery.ts'
import { instructionHintMessages } from '../instruction-hint.ts'
import { currentWorkingDirectory } from '../working-directory.ts'

export function hasPreStepFilter(action: Action) {
  return action.sources !== undefined || action.keepKinds !== undefined || action.instructionHint !== undefined
    || (Array.isArray(action.blockKinds) && action.blockKinds.length > 0)
    || (Array.isArray(action.blockPlugins) && action.blockPlugins.length > 0)
}

export function preparePreStepFilter(action: Action, plugin: string): BindAction | undefined {
  const label = labelOf(action)
  if (action.instructionHint !== undefined && (typeof action.instructionHint !== 'string' || !action.instructionHint.trim())) {
    throw new TypeError(`${plugin}: ${label}.instructionHint must be a non-empty template string`)
  }
  const sources = NAME_LIST.parse(action.sources, plugin, `${label}.sources`)
  const keepKinds = NAME_LIST.parse(action.keepKinds, plugin, `${label}.keepKinds`)
  const blockKinds = NAME_LIST.parse(action.blockKinds, plugin, `${label}.blockKinds`)
  const parsedBlockPlugins = NAME_LIST.parse(action.blockPlugins, plugin, `${label}.blockPlugins`)
  const blockPlugins = parsedBlockPlugins === undefined || parsedBlockPlugins.size === 0
    ? undefined
    : new Set([...parsedBlockPlugins].map((name) => name.toLowerCase()))
  if (sources !== undefined && keepKinds !== undefined) {
    throw new TypeError(`${plugin}: ${label} cannot combine sources with keepKinds — 两种过滤语义的保留集定义不同`)
  }
  if (blockKinds !== undefined && (sources !== undefined || keepKinds !== undefined)) {
    throw new TypeError(`${plugin}: ${label} cannot combine blockKinds with sources or keepKinds`)
  }
  const excludeKinds = blockKinds !== undefined && blockKinds.size > 0
  if (!hasPreStepFilter(action)) return
  return (ctx, { warnOnce, on, collect, take, ruleNotice }) => collect(on('agent/pre-step', async ({ agent, messages: claimed } = {}, next) => {
    const decision = await next()
    try {
      if (decision?.kind === 'reject') return decision
      if (!Array.isArray(decision?.messages)) return decision
      let messages = decision.messages
      if (sources !== undefined) {
        messages = messages.filter((message) => sources.has(message?.source?.kind))
      } else if (keepKinds !== undefined && Array.isArray(claimed)) {
        const baseline = new Set(claimed)
        const baselineIds = new Set(claimed
          .map((message) => message?.id)
          .filter((id) => id !== undefined && id !== null))
        messages = messages.filter((message) =>
          baseline.has(message)
          || (message?.id !== undefined && message?.id !== null && baselineIds.has(message.id))
          || keepKinds.has(message?.source?.kind))
      }
      if (excludeKinds || blockPlugins !== undefined) {
        messages = messages.filter((message) => {
          const source = message?.source
          if (blockKinds?.has(source?.kind)) return false
          if (!blockPlugins || !isPluginKind(source?.kind)) return true
          const name = pluginIdentityOf(source)
          return typeof name !== 'string' || !blockPlugins.has(name.toLowerCase())
        })
      }
      if (action.instructionHint !== undefined) {
        const instructionHinted = agent?.session?.deriveMessages?.().some(message => (message?.source?.kind as string) === 'instruction-hint') === true
        const cwd = currentWorkingDirectory(ctx, agent?.session)
        messages = instructionHintMessages(messages, { instructionHinted, cwd }, { messageTemplate: action.instructionHint }, ruleNotice)
      }
      const changed = messages.length !== decision.messages.length || messages.some((message, index) => message !== decision.messages[index])
      return changed && take({ agent }) ? { ...decision, messages } : decision
    } catch (error) {
      warnOnce(`${plugin}: pre-step-filter action ${label} failed, keeping every message: ${actionFailure(error)}`)
      return decision
    }
  }))
}
