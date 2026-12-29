import type { Agent } from '@deepseek-ai/dsh-agent'
import type { BoundEntry } from './runtime/bind-rule.ts'
import { actionMatches, ruleFrame } from './conditions/evaluation.ts'
import { modelOf } from './conditions/subject.ts'

export const SOUL_ORGANIZE_TASK = 'soul-continuity-organize'

const dispatches = new WeakMap<Agent['session'], Map<BoundEntry, AbortController>>()

export function bindAuxiliaryDispatch(agent: Agent, entry: BoundEntry) {
  let entries = dispatches.get(agent.session)
  if (!entries) dispatches.set(agent.session, entries = new Map())
  const controller = new AbortController()
  entries.set(entry, controller)
  return () => {
    entries.delete(entry)
    controller.abort(new Error('辅助模型派遣规则已释放'))
    if (!entries.size) dispatches.delete(agent.session)
  }
}

export function auxiliaryDispatch(agent: Agent, moduleId: string, task: string): { signal: AbortSignal; inputTarget?: number } | undefined {
  const entries = dispatches.get(agent.session)
  if (!entries) return
  const frame = ruleFrame('session/event', [agent.session], undefined, agent.ctx)
  frame.subject.agent = agent
  frame.subject.model = modelOf(undefined, agent)
  for (const [entry, controller] of entries) {
    if (entry.sourceModuleId === moduleId && entry.action.task === task && actionMatches(entry, frame)) {
      return { signal: controller.signal, inputTarget: entry.action.assistedInputTarget }
    }
  }
}

export function auxiliaryDispatchSignal(agent: Agent, moduleId: string, task: string): AbortSignal | undefined {
  return auxiliaryDispatch(agent, moduleId, task)?.signal
}
