import type { Context } from '@deepseek-ai/cordis'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { ModuleToolHost } from './module-tool-target.ts'
import { memoryView } from '../host/memory-view.ts'
import type { MemoryKnowledgeOwner } from '../host/memory-knowledge.ts'
import { MEMORY_CONTEXT_SERVICE } from '../engine/service-names.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'

type Observation = string | number | boolean | null | Observation[] | { [key: string]: Observation }
export interface MemoryStateObservation {
  status: (exec: ToolExecution, moduleId: string) => Observation | Promise<Observation>
  check: (exec: ToolExecution, moduleId: string, includeUpgrade?: boolean) => Observation | Promise<Observation>
}

export function recordAccess(host: Pick<ModuleToolHost, 'target'>, knowledge: (() => MemoryKnowledgeOwner | undefined) | undefined, exec: ToolExecution, moduleId: string) {
  exec.signal.throwIfAborted()
  const agent = exec.agent, session = agent?.session
  if (!agent || !session?.id) throw new Error('记录操作需要真实会话')
  const target = host.target(exec, moduleId), owner = knowledge?.()
  const verify = () => {
    exec.signal.throwIfAborted()
    if (knowledge?.() !== owner || host.target(exec, moduleId).dir !== target.dir || exec.agent?.session !== session) throw new Error('记录来源或会话已变化')
  }
  const visibleIds = () => new Set((owner ? owner.records(target.dir) : memoryView(target.dir).visible()).map(row => row.entryId))
  return { exec, agent, session, owner, target, verify, visibleIds }
}

const fields = {
  status: [], check: ['includeUpgrade'], assist: [], pending: ['limit', 'cursor'],
  consolidate: ['text', 'refs', 'expectedRevision'],
  learn: ['text', 'layer', 'ref', 'refs', 'previous', 'assessment', 'expectedRevision'],
}

export async function manageRecords(
  ctx: Context, observe: MemoryStateObservation | undefined, access: ReturnType<typeof recordAccess>, action: keyof typeof fields,
  request: { limit?: number; cursor?: string; includeUpgrade?: boolean; text?: string; layer?: string; ref?: string
    refs?: string[]; previous?: string; assessment?: unknown; expectedRevision?: string },
) {
  const allowed: string[] = fields[action]
  if (Object.keys(request).some(key => !allowed.includes(key))) throw new Error('记录操作参数无效')
  const { exec, agent, session: { id: sessionId }, owner, target, verify } = access
  if (action === 'pending' || action === 'learn' || action === 'consolidate') {
    if (!owner) throw new Error('模块记忆持久状态不可用')
    if (action === 'pending') {
      const page = await owner.pendingPage({ directory: target.dir, sessionId }, request, exec.signal, verify)
      return { sessionId, ...page }
    }
    if (action === 'learn') {
      const learning = await owner.learn(target.dir, request as Parameters<MemoryKnowledgeOwner['learn']>[1], exec.signal, verify)
      return { sessionId, learning: learning as Observation }
    }
    const publication = await owner.consolidate(target.dir, sessionId, request as Parameters<MemoryKnowledgeOwner['consolidate']>[2], exec.signal, verify)
    return { sessionId, publication: publication as Observation }
  }
  const assisted = ctx.get(MEMORY_CONTEXT_SERVICE) as { requestAssisted?: (id: string, agent: Agent) => Promise<Record<string, unknown>>; assistedStatus?: (id: string, agent: Agent) => Record<string, unknown> } | undefined
  if (action === 'assist') {
    if (!assisted?.requestAssisted) throw new Error('辅助整理不可用')
    return { sessionId, assistedConsolidation: await assisted.requestAssisted(target.id, agent) as Observation }
  }
  const observation = await observe?.[action](exec, target.id, request.includeUpgrade)
  verify()
  const state = owner?.status(target.dir)
  const { binding: _binding, ...summary } = state ?? { state: 'unavailable', reason: '模块记忆持久状态不可用' }
  const recording = owner && state?.state !== 'unavailable' ? owner.recording(target.dir) : { persisted: 0, pending: 0, derivedFailed: 0 }
  const assistedConsolidation = assisted?.assistedStatus?.(target.id, agent) as Observation
  return { sessionId, knowledge: summary, recording,
    ...(assistedConsolidation === undefined ? {} : { assistedConsolidation }), ...(observation === undefined ? {} : { observation }) }
}
