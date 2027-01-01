import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { MODULE_ID_PARAM } from './module-tool-target.ts'
import type { ModuleToolHost } from './module-tool-target.ts'
import { MODULE_TOOL_NAMES } from '../shared/capabilities/module-configuration.ts'
import type { MemoryKnowledgeOwner } from '../host/memory-knowledge.ts'
import { MEMORY_CONTEXT_SERVICE } from '../engine/service-names.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'

type Observation = string | number | boolean | null | Observation[] | { [key: string]: Observation }
export interface MemoryStateObservation {
  status: (exec: ToolExecution, moduleId: string) => Observation | Promise<Observation>
  check: (exec: ToolExecution, moduleId: string, includeUpgrade?: boolean) => Observation | Promise<Observation>
}

export function registerManageMemoryTool(ctx: Context, host: Pick<ModuleToolHost, 'target'>, observe: MemoryStateObservation | undefined, knowledge?: () => MemoryKnowledgeOwner | undefined): () => void {
  const fiber = ctx.inject(['tools'], toolsCtx => toolsCtx.tools.register(defineTool({
    name: MODULE_TOOL_NAMES.manageMemory,
    description: [
      'status 读取模块记忆状态、版本和辅助整理进度。check 只读诊断，不刷新索引，可用 includeUpgrade=true 展开升级候选。',
      'pending 取待整理记录、总数和 consolidationRevision。limit 为 1–50，默认 20，翻页时保持 limit 并传 cursor=nextCursor。',
      'consolidate 提交 text 和 refs，至少引用一条待整理 entryId，expectedRevision 取 consolidationRevision。按 publication.processed 和 remaining 核对进度，发布后从首页重新查询。',
      'learn 提交 text、自定义分层 layer 和正式记录 ref，可用 refs 补充来源，previous 指定替换的同层条目 ID。expectedRevision 取 knowledge.learningRevision。assessment.decision=adopt 时采纳，其余保留为候选。',
      'assist 请求无工具辅助整理，用 status 查看结果。',
    ].join('\n'),
    parameters: {
      moduleId: MODULE_ID_PARAM, action: { type: 'string', enum: ['status', 'check', 'pending', 'consolidate', 'learn', 'assist'], required: true },
      limit: { type: 'integer' }, cursor: { type: 'string' },
      layer: { type: 'string' }, ref: { type: 'string' }, previous: { type: 'string' },
      assessment: { type: 'json' },
      text: { type: 'string' }, expectedRevision: { type: 'string' },
      refs: { type: 'array', items: { type: 'string' } },
      includeUpgrade: { type: 'boolean' },
    },
    output: { schema: { type: 'object', additionalProperties: false, properties: {
      sessionId: { type: 'string' },
      observation: { type: 'json' },
      knowledge: { type: 'json' },
      recording: { type: 'json' },
      entries: { type: 'array', items: { type: 'object', properties: {
        entryId: { type: 'string', required: true }, type: { type: 'string', required: true }, recordedAt: { type: 'string', required: true },
        topic: { type: 'string' }, summary: { type: 'string', required: true }, data: { type: 'json' },
      }, additionalProperties: false } },
      total: { type: 'integer' }, nextCursor: { type: 'string' }, consolidationRevision: { type: 'string' },
      publication: { type: 'json' },
      learning: { type: 'json' },
      assistedConsolidation: { type: 'json' },
    } }, render: (args, value) => {
      const compact = args.action === 'status' || args.action === 'check'
      const text = compact ? JSON.stringify(value, (key, item) =>
        ['attempts', 'backlog', 'omitted'].includes(key) && Array.isArray(item) ? item.length : item) : JSON.stringify(value)
      return [{ type: 'text', text }]
    } },
    execute: async (args, exec) => {
      const { moduleId, action, ...request } = args
      const fields = {
        status: [], check: ['includeUpgrade'], assist: [], pending: ['limit', 'cursor'],
        consolidate: ['text', 'refs', 'expectedRevision'],
        learn: ['text', 'layer', 'ref', 'refs', 'previous', 'assessment', 'expectedRevision'],
      }
      const allowed: string[] = fields[action]
      if (!allowed || Object.keys(request).some(key => !allowed.includes(key))) throw new Error('记忆操作或参数无效')
      exec.signal.throwIfAborted()
      const target = host.target(exec, moduleId), sessionId = exec.agent?.session.id
      if (!sessionId) throw new Error('记忆操作缺少实际会话身份')
      const owner = knowledge?.()
      const verify = () => {
        exec.signal.throwIfAborted()
        if (knowledge?.() !== owner || host.target(exec, moduleId).dir !== target.dir || exec.agent?.session.id !== sessionId) throw new Error('记忆来源或会话已变化')
      }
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
        if (!exec.agent || !assisted?.requestAssisted) throw new Error('辅助整理不可用')
        return { sessionId, assistedConsolidation: await assisted.requestAssisted(target.id, exec.agent) as Observation }
      }
      const observation = await observe?.[action](exec, target.id, request.includeUpgrade)
      verify()
      const access = owner?.status(target.dir)
      const { binding: _binding, ...summary } = access ?? { state: 'unavailable', reason: '模块记忆持久状态不可用' }
      const recording = owner && access?.state !== 'unavailable' ? owner.recording(target.dir) : { persisted: 0, pending: 0, derivedFailed: 0 }
      const assistedConsolidation = exec.agent && assisted?.assistedStatus?.(target.id, exec.agent) as Observation
      return { sessionId, knowledge: summary, recording,
        ...(assistedConsolidation === undefined ? {} : { assistedConsolidation }), ...(observation === undefined ? {} : { observation }) }
    },
  })))
  return () => { void fiber.dispose() }
}
