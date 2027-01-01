import type { Context } from '@deepseek-ai/cordis'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { ModuleToolHost } from './module-tool-target.ts'
import type { MemoryKnowledgeOwner } from '../host/memory-knowledge.ts'
import { MEMORY_CONTEXT_SERVICE } from '../engine/service-names.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'

type Observation = string | number | boolean | null | Observation[] | { [key: string]: Observation }
export interface MemoryStateObservation {
  status: (exec: ToolExecution, moduleId: string) => Observation | Promise<Observation>
  check: (exec: ToolExecution, moduleId: string) => Observation | Promise<Observation>
}

export function recordAccess(host: Pick<ModuleToolHost, 'target'>, knowledge: (() => MemoryKnowledgeOwner | undefined) | undefined, exec: ToolExecution, moduleId: string) {
  exec.signal.throwIfAborted()
  const target = host.target(exec, moduleId), owner = knowledge?.()
  const verify = () => {
    exec.signal.throwIfAborted()
    if (knowledge?.() !== owner || host.target(exec, moduleId).dir !== target.dir) throw new Error('记录来源已变化')
  }
  return { exec, owner, target, verify }
}

export function recordAuthor(access: ReturnType<typeof recordAccess>) {
  const agent = access.exec.agent, session = agent?.session
  if (!agent || !session?.id) throw new Error('写入记录需要真实会话')
  const verify = () => {
    access.verify()
    if (access.exec.agent?.session !== session) throw new Error('记录会话已变化')
  }
  return { agent, session, verify }
}

const fields = {
  status: [], check: [], assist: ['full'],
  consolidate: ['text', 'refs', 'expectedRevision'],
  learn: ['text', 'layer', 'ref', 'refs', 'previous', 'assessment', 'expectedRevision'],
}

export async function manageRecords(
  ctx: Context, observe: MemoryStateObservation | undefined, access: ReturnType<typeof recordAccess>, action: keyof typeof fields,
  request: object,
) {
  const allowed: string[] = fields[action]
  if (Object.keys(request).some(key => !allowed.includes(key))) throw new Error('记录操作参数无效')
  const { exec, owner, target } = access
  const assisted = ctx.get(MEMORY_CONTEXT_SERVICE) as { requestAssisted?: (id: string, agent: Agent, mode?: 'full') => Promise<Record<string, unknown>>; assistedStatus?: (id: string, agent: Agent) => Record<string, unknown> } | undefined
  if (action === 'status' || action === 'check') {
    const agent = exec.agent, session = agent?.session
    const observation = session?.id ? await observe?.[action](exec, target.id) : undefined
    access.verify()
    if (exec.agent?.session !== session) throw new Error('记录会话已变化')
    const state = owner?.status(target.dir)
    const { binding: _binding, ...summary } = state ?? { state: 'unavailable', reason: '模块记忆持久状态不可用' }
    const recording = owner && state?.state !== 'unavailable' ? owner.recording(target.dir) : { persisted: 0, pending: 0 }
    const assistedConsolidation = agent && session?.id ? assisted?.assistedStatus?.(target.id, agent) as Observation : undefined
    return { ...(session?.id ? { sessionId: session.id } : {}), knowledge: summary, recording,
      ...(assistedConsolidation === undefined ? {} : { assistedConsolidation }), ...(observation === undefined ? {} : { observation }) }
  }
  const { agent, session: { id: sessionId }, verify } = recordAuthor(access)
  if (action === 'learn' || action === 'consolidate') {
    if (!owner) throw new Error('模块记忆持久状态不可用')
    if (action === 'learn') {
      const learning = await owner.learn(target.dir, request as Parameters<MemoryKnowledgeOwner['learn']>[1], exec.signal, verify)
      return { sessionId, learning: learning as Observation }
    }
    const publication = await owner.consolidate(target.dir, sessionId, request as Parameters<MemoryKnowledgeOwner['consolidate']>[2], exec.signal, verify)
    return { sessionId, publication: publication as Observation }
  }
  if (!assisted?.requestAssisted) throw new Error('辅助整理不可用')
  const full = 'full' in request ? request.full : undefined
  if (full !== undefined && typeof full !== 'boolean') throw new Error('full 必须是布尔值')
  return { sessionId, assistedConsolidation: await assisted.requestAssisted(target.id, agent, full ? 'full' : undefined) as Observation }
}
