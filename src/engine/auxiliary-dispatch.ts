import type { Agent } from '@deepseek-ai/dsh-agent'
import type { BoundEntry } from './runtime/bind-rule.ts'
import { actionMatches, ruleFrame } from './conditions/evaluation.ts'
import { modelOf } from './conditions/subject.ts'

export const MEMORY_ORGANIZE_TASK = 'memory-organize'

export interface CustomDispatch {
  task: string
  trigger: 'turn-end' | 'interval'
  signal: AbortSignal
  inputVariable: string
  outputVariable: string
  inputTarget?: number
}

const dispatches = new WeakMap<Agent['session'], Map<BoundEntry, AbortController>>()

export function bindAuxiliaryDispatch(agent: Agent, entry: BoundEntry) {
  let entries = dispatches.get(agent.session)
  if (!entries) dispatches.set(agent.session, entries = new Map())
  const controller = new AbortController()
  entries.set(entry, controller)
  return () => {
    entries.delete(entry)
    controller.abort(new Error('辅助模型规则已释放'))
    if (!entries.size) dispatches.delete(agent.session)
  }
}

function* matchingActions(agent: Agent, moduleId: string, kind: 'auxiliary-dispatch' | 'auxiliary-prompt', select: (action: BoundEntry['action']) => boolean) {
  const entries = dispatches.get(agent.session)
  if (!entries) return
  const frame = ruleFrame('session/event', [agent.session], undefined, agent.ctx)
  frame.subject.agent = agent
  frame.subject.model = modelOf(undefined, agent)
  for (const [entry, controller] of entries) {
    if (entry.kind === kind && entry.sourceModuleId === moduleId && select(entry.action) && actionMatches(entry, frame)) {
      yield { signal: controller.signal, action: entry.action }
    }
  }
}

export function auxiliaryPromptText(text: unknown): string {
  if (typeof text !== 'string' || !text.trim()) throw new TypeError('辅助模型提示词不能为空')
  return text
}

export function auxiliaryPrompt(agent: Agent, moduleId: string, task: string): { signal: AbortSignal; text: string } {
  const [match, conflict] = matchingActions(agent, moduleId, 'auxiliary-prompt', action => action.task === task)
  if (!match) throw new Error('缺少生效的辅助模型提示词规则：' + task)
  if (conflict) throw new Error('多条辅助模型提示词规则同时生效：' + task)
  return { signal: match.signal, text: auxiliaryPromptText(match.action.text) }
}

export function auxiliaryDispatch(agent: Agent, moduleId: string, task: string): { signal: AbortSignal; inputTarget?: number } | undefined {
  const [match] = matchingActions(agent, moduleId, 'auxiliary-dispatch', action => action.task === task)
  if (match) return { signal: match.signal, inputTarget: match.action.assistedInputTarget }
}

export function customDispatches(agent: Agent, moduleId: string, trigger: CustomDispatch['trigger']): CustomDispatch[] {
  const matches = matchingActions(agent, moduleId, 'auxiliary-dispatch',
    action => action.task !== MEMORY_ORGANIZE_TASK && (action.trigger ?? 'turn-end') === trigger)
  const tasks: CustomDispatch[] = []
  for (const { action, signal } of matches) {
    const { task, inputVariable, outputVariable, assistedInputTarget: inputTarget } = action
    if (task && inputVariable && outputVariable) tasks.push({ task, trigger, signal, inputVariable, outputVariable, inputTarget })
  }
  return tasks
}

export function auxiliaryDispatchSignal(agent: Agent, moduleId: string, task: string): AbortSignal | undefined {
  return auxiliaryDispatch(agent, moduleId, task)?.signal
}
