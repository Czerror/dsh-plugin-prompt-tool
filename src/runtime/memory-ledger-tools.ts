import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MEMORY_CONTEXT_SERVICE } from '../engine/service-names.ts'
import { MODULE_TOOL_NAMES } from '../shared/capabilities/module-configuration.ts'
import { MODULE_ID_PARAM } from './module-tool-target.ts'
import type { ModuleToolHost } from './module-tool-target.ts'
import { appendMemoryLedger, closeMemoryLedger, clearLedgerIndex, readMemoryLedger } from '../host/memory-ledger.ts'
import { recallMemory, type RecallRequest } from '../host/memory-recall.ts'
import { memoryView } from '../host/memory-view.ts'
import { rootSession } from './memory-knowledge.ts'
import type { MemoryKnowledgeOwner, ContinuitySource } from '../host/memory-knowledge.ts'
import { revisionOf } from '../host/module-write.ts'

export function registerMemoryLedgerTools(ctx: Context, host: Pick<ModuleToolHost, 'target'>, knowledge?: () => MemoryKnowledgeOwner | undefined): () => void {
  const fiber = ctx.inject(['tools'], toolsCtx => {
    const usage = new WeakMap<Agent['session'], number>()
    const offTurn = toolsCtx.on('session/event', (session, event) => {
      if (event.type === 'turn/start') usage.set(session, 0)
    }, { global: true })
    const offTool = toolsCtx.tools.register(defineTool({
      name: MODULE_TOOL_NAMES.moduleMemory,
      description: [
        '读写目标模块的记忆账本。append 传自定义分类 type、正文 text，可附 JSON 数据 data、出处 ref。作者和时间由宿主提供。',
        'pending=true 标记未结，handoff=true 标记交接。append 附 targetId 替代旧记录，另附 invalidate=true 使其失效。close 传 targetId、结果 outcome 和原因 reason 收口未结事项。',
        'list 按 type、query 或 targetId 查历史，view=pending 查未结，保留条件和 limit 用 nextCursor 翻页。supersededBy、invalidatedBy、closedBy 指向后续记录。',
        'recall 加 query 查有效记忆，resume 查交接和未结，最多三条。detail 加 targetId 看摘要和来源，reference 可交给 open_reference。三种操作每轮合计 8 KiB，完整账本数据用 list 查。',
      ].join('\n'),
      parameters: {
        moduleId: MODULE_ID_PARAM,
        action: { type: 'string', enum: ['list', 'recall', 'resume', 'detail', 'append', 'close'], required: true },
        targetId: { type: 'string' }, outcome: { type: 'string' }, reason: { type: 'string' },
        type: { type: 'string' }, data: { type: 'json' },
        pending: { type: 'boolean' }, handoff: { type: 'boolean' }, invalidate: { type: 'boolean' },
        view: { type: 'string', enum: ['history', 'pending', 'open', 'pending-review'] }, cursor: { type: 'string' },
        query: { type: 'string' }, text: { type: 'string' }, '概要': { type: 'string' }, ref: { type: 'string' }, limit: { type: 'integer' },
      },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: {
          entry: { type: 'object', additionalProperties: true }, entries: { type: 'array', items: { type: 'object', additionalProperties: true } }, total: { type: 'integer' },
          nextCursor: { type: 'string' }, initialized: { type: 'boolean' }, revision: { type: 'string' },
          derived: { type: 'object', additionalProperties: true },
          persisted: { type: 'boolean' }, reference: { type: 'json' },
        } },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async (args, exec) => {
        const { action, moduleId, ...input } = args
        exec.signal.throwIfAborted()
        const target = host.target(exec, moduleId)
        const agent = exec.agent, session = agent?.session
        if (!agent || !session) throw new Error('模块记忆需要真实会话')
        const owner = knowledge?.()
        if (knowledge && !owner) throw new Error('模块记忆服务不可用')
        const visibleIds = () => new Set((owner ? owner.records(target.dir) : memoryView(target.dir).visible()).map(row => row.entryId))
        if (action === 'list') {
          if (Object.keys(input).some(key => !['limit', 'type', 'view', 'cursor', 'query', 'targetId'].includes(key))) throw new Error('读取账本不接受写入字段')
          return readMemoryLedger(target.dir, input, visibleIds())
        }
        if (action === 'recall' || action === 'resume' || action === 'detail') {
          let request: RecallRequest
          if (action === 'recall' && input.query?.trim() && Buffer.byteLength(input.query) <= 8192) request = { action, query: input.query }
          else if (action === 'detail' && input.targetId && /^[a-f0-9]{64}$/.test(input.targetId)) request = { action, targetId: input.targetId }
          else if (action === 'resume') request = { action }
          else throw new Error('recall 需要非空 query（最多 8 KiB），detail 需要有效 targetId')
          if (Object.keys(input).some(key => !Object.hasOwn(request, key))) throw new Error('共享记忆读取包含无关字段')
          const result = owner ? owner.recall(target.dir, target.id, request) : recallMemory(memoryView(target.dir), target.id, request)
          const used = usage.get(session)
          if (used !== undefined) {
            const bytes = used + Buffer.byteLength(JSON.stringify(result))
            if (bytes > 8192) throw new Error('本轮共享记忆读取已达 8 KiB，请在下一轮继续')
            usage.set(session, bytes)
          }
          return result
        }
        const commit = (origin?: ContinuitySource) => {
          if (knowledge?.() !== owner || host.target(exec, moduleId).dir !== target.dir || exec.agent?.session !== session) throw new Error('账本来源已变化')
          const caller = { sessionId: session.id, signal: exec.signal, origin, visibleIds }
          if (action === 'close') {
            const { targetId, outcome, reason } = input
            if (!targetId || !outcome || !reason) throw new Error('收口需要 targetId、outcome 与 reason')
            return closeMemoryLedger(target.dir, { ...input, targetId, outcome, reason }, caller)
          }
          if (action !== 'append' || !input.type) throw new Error('追加账本需要 type')
          return appendMemoryLedger(target.dir, { ...input, type: input.type }, caller)
        }
        if (!owner) return { ...commit(), persisted: true }
        const operation = revisionOf(JSON.stringify([session.id, exec.callId]))
        const result = await owner.record(target.dir, session.id, operation, commit, exec.signal, { session, root: rootSession(ctx, agent) })
        if (result.reference) {
          const runtime = ctx.get(MEMORY_CONTEXT_SERVICE) as {
            recorded?: (id: string, agent: Agent, entryId: string, programCallId?: string) => void
          } | undefined
          runtime?.recorded?.(target.id, agent, result.reference.entryId, exec.parent && exec.rootCallId)
        }
        return result
      },
    }))
    return () => { offTurn(); offTool(); clearLedgerIndex() }
  })
  return () => { void fiber.dispose() }
}
