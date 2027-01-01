import type { Agent } from '@deepseek-ai/dsh-agent'
import type { BoundEntry } from './runtime/bind-rule.ts'
import { actionMatches, ruleFrame } from './conditions/evaluation.ts'
import { modelOf } from './conditions/subject.ts'
import { compareEntries } from './execution/schedule.ts'

export const MEMORY_ORGANIZE_TASK = 'memory-organize'

interface Dispatch {
  agent: Agent
  moduleId: string
  task: string
  text: string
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

export function manualOrganization(agent: Agent, moduleId: string): Pick<Dispatch, 'signal' | 'text'> {
  const actions = [...dispatches.get(agent.session) ?? []].filter(([entry]) =>
    entry.moduleId === moduleId && entry.action.task === MEMORY_ORGANIZE_TASK)
  const manual = actions.filter(([entry]) => entry.action.trigger === 'manual')
  // 显式整理可以在自动启动阈值以下运行。单独定义的手动规则仍按自己的条件选择。
  const frame = manual.length ? dispatchFrame(agent) : undefined
  const [match, conflict] = frame ? manual.filter(([entry]) => actionMatches(entry, frame)) : actions
  if (!match?.[0].action.text) throw new Error('缺少可用的记忆整理动作')
  if (conflict) throw new Error('多个记忆整理动作可用，无法确定手动整理的提示词')
  return { signal: match[1].signal, text: match[0].action.text }
}

function* dispatchMatches(agents: readonly Agent[], select: (entry: BoundEntry) => boolean) {
  const matches = agents.flatMap(agent => {
    const entries = dispatches.get(agent.session)
    if (!entries) return []
    const frame = dispatchFrame(agent)
    return [...entries].filter(([entry]) => select(entry) && actionMatches(entry, frame))
      .map(([entry, controller]) => ({ agent, entry, signal: controller.signal }))
  })
  matches.sort((a, b) => compareEntries(a.entry, b.entry))
  if (agents.length === 1) return yield* matches
  const seen = new Set<string>()
  for (const match of matches) {
    const { moduleId, ruleId, id } = match.entry
    const key = JSON.stringify([moduleId, ruleId, id])
    if (seen.has(key)) continue
    seen.add(key)
    yield match
  }
}

export function auxiliaryDispatches(agents: readonly Agent[], moduleIds: readonly string[], trigger: 'turn-end' | 'interval') {
  const mounted = new Set(moduleIds)
  const organize = new Set<string>()
  const matches = dispatchMatches(agents, ({ action, moduleId }) =>
    mounted.has(moduleId) && (action.trigger ?? 'turn-end') === trigger)
  const tasks: (Dispatch | CustomDispatch)[] = []
  for (const { agent, entry, signal } of matches) {
    const { task, text, inputVariable, outputVariable, assistedInputTarget: inputTarget } = entry.action
    if (!task || !text) continue
    const dispatch = { agent, moduleId: entry.moduleId, task, text, signal, inputTarget, matches: () => actionMatches(entry, dispatchFrame(agent)) }
    if (task === MEMORY_ORGANIZE_TASK) {
      if (organize.has(entry.moduleId)) continue
      tasks.push(dispatch)
      organize.add(entry.moduleId)
    } else if (inputVariable && outputVariable) tasks.push({ ...dispatch, inputVariable, outputVariable })
  }
  return tasks
}
