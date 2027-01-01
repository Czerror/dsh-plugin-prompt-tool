import type { Agent } from '@deepseek-ai/dsh-agent'
import { eventMessage, isPluginKind, PROMPT_SOURCE } from '../engine/delivery.ts'
import { isSuccessfulCompactionEnd } from '../engine/compaction-epoch.ts'
import type { RuleMemoryReminder } from '../engine/rule-runtime.ts'

export const noticePlugin = 'memory-ledger-receipt'

export function emptyReminders(sessionId: string) {
  return { sessionId, epoch: -1, versions: {} as Record<string, string>, notices: [] as string[] }
}
type Reminders = ReturnType<typeof emptyReminders>

export function advanceReminders(state: Reminders, event: { seq: number; type: string }) {
  if (isSuccessfulCompactionEnd(event)) return { ...state, epoch: event.seq, versions: {} }
  if (event.type !== 'user/message') return state
  const source = eventMessage(event)?.source
  if (!source) return state
  if (source.kind === PROMPT_SOURCE && source.plugin === noticePlugin && typeof source.moduleId === 'string') {
    return { ...state, notices: [...state.notices, source.moduleId] }
  }
  const accept = (moduleId: unknown, sessionId: unknown, mark: unknown) => {
    if (sessionId !== state.sessionId || typeof moduleId !== 'string' || !mark || typeof mark !== 'object') return
    if ('epoch' in mark && mark.epoch === state.epoch && 'pendingVersion' in mark && typeof mark.pendingVersion === 'string') {
      state = { ...state, versions: { ...state.versions, [moduleId]: mark.pendingVersion } }
    }
  }
  if (isPluginKind(source.kind)) accept(source.moduleId, source.sessionId, source.memoryReminder)
  if (source.kind === 'runtime-context' && source.form === 'snapshot') {
    for (const section of source.sections ?? []) {
      for (const match of section.text?.matchAll(/<!-- memory-reminder:([A-Za-z0-9+/=]+) -->/g) ?? []) {
        try {
          const mark = JSON.parse(Buffer.from(match[1]!, 'base64').toString('utf8'))
          accept(mark.moduleId, mark.sessionId, mark)
        } catch { continue }
      }
    }
  }
  return state
}

export function createMemoryReminder(
  readProjection: (moduleId: string, agent: Agent) => { open: number; pendingVersion: string },
  readState: (agent: Agent) => Reminders | undefined,
): RuleMemoryReminder {
  return { read(moduleId, value) {
    const agent = value as Agent
    if (!agent?.session?.id) return
    try {
      const { open: count, pendingVersion } = readProjection(moduleId, agent)
      if (!count) return { count, pendingVersion, epoch: -1, due: false }
      const { epoch, versions } = readState(agent) ?? agent.session.snapshotEvents()
        .reduce(advanceReminders, emptyReminders(agent.session.id))
      return { count, pendingVersion, epoch, due: versions[moduleId] !== pendingVersion }
    } catch { return undefined }
  } }
}
