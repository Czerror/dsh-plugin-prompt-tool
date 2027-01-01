import type { Agent } from '@deepseek-ai/dsh-agent'
import type { BoundEntry } from './runtime/bind-rule.ts'
import { actionMatches, ruleFrame } from './conditions/evaluation.ts'
import { modelOf } from './conditions/subject.ts'
import { compareEntries } from './execution/schedule.ts'

export const MEMORY_ORGANIZE_TASK = 'memory-organize'

interface Dispatch {
  moduleId: string
  task: string
  signal: AbortSignal
  inputTarget?: number
  matches(): boolean
}

export interface CustomDispatch extends Dispatch {
  inputVariable: string
  outputVariable: string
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

function dispatchFrame(agent: Agent) {
  const frame = ruleFrame('session/event', [agent.session], undefined, agent.ctx)
  frame.subject.agent = agent
  frame.subject.model = modelOf(undefined, agent)
  return frame
}

function* matchingActions(agent: Agent, kind: 'auxiliary-dispatch' | 'auxiliary-prompt', select: (entry: BoundEntry) => boolean) {
  const entries = dispatches.get(agent.session)
  if (!entries) return
  const frame = dispatchFrame(agent)
  const candidates = [...entries].filter(([entry]) => entry.kind === kind)
  if (kind === 'auxiliary-dispatch') candidates.sort(([a], [b]) => compareEntries(a, b))
  for (const [entry, controller] of candidates) {
    if (select(entry) && actionMatches(entry, frame)) yield { signal: controller.signal, entry }
  }
}

export function auxiliaryPromptText(text: unknown): string {
  if (typeof text !== 'string' || !text.trim()) throw new TypeError('辅助模型提示词不能为空')
  return text
}

export function auxiliaryPrompt(agent: Agent, moduleId: string, task: string): { signal: AbortSignal; text: string } {
  const [match, conflict] = matchingActions(agent, 'auxiliary-prompt', entry => entry.moduleId === moduleId && entry.action.task === task)
  if (!match) throw new Error('缺少生效的辅助模型提示词规则：' + task)
  if (conflict) throw new Error('多条辅助模型提示词规则同时生效：' + task)
  return { signal: match.signal, text: auxiliaryPromptText(match.entry.action.text) }
}

export function auxiliaryDispatches(agent: Agent, moduleIds: readonly string[], trigger: 'turn-end' | 'interval') {
  const mounted = new Set(moduleIds)
  const organize = new Set<string>()
  const matches = matchingActions(agent, 'auxiliary-dispatch', ({ action, moduleId }) =>
    mounted.has(moduleId) && (action.trigger ?? 'turn-end') === trigger && !(action.task === MEMORY_ORGANIZE_TASK && organize.has(moduleId)))
  const tasks: (Dispatch | CustomDispatch)[] = []
  for (const { entry, signal } of matches) {
    const { task, inputVariable, outputVariable, assistedInputTarget: inputTarget } = entry.action
    if (!task) continue
    const dispatch = { moduleId: entry.moduleId, task, signal, inputTarget, matches: () => actionMatches(entry, dispatchFrame(agent)) }
    if (task === MEMORY_ORGANIZE_TASK) {
      tasks.push(dispatch)
      organize.add(entry.moduleId)
    } else if (inputVariable && outputVariable) tasks.push({ ...dispatch, inputVariable, outputVariable })
  }
  return tasks
}
