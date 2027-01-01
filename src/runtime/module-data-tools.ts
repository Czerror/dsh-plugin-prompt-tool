import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MEMORY_CONTEXT_SERVICE } from '../engine/service-names.ts'
import { MODULE_TOOL_NAMES, DATA_READ_ACTIONS, DATA_WRITE_ACTIONS } from '../shared/capabilities/catalog.ts'
import { MODULE_ID_PARAM } from './module-tool-target.ts'
import type { ModuleToolHost } from './module-tool-target.ts'
import { appendMemoryLedger, closeMemoryLedger, clearLedgerIndex, readMemoryLedger } from '../host/memory-ledger.ts'
import { recallMemory, type RecallRequest } from '../host/memory-recall.ts'
import { memoryView } from '../host/memory-view.ts'
import { rootSession } from './memory-knowledge.ts'
import type { MemoryKnowledgeOwner, ContinuitySource } from '../host/memory-knowledge.ts'
import { revisionOf } from '../host/module-write.ts'
import type { SessionVariableOwner } from '../host/session-variables.ts'
import { runVariables, variableRevisions } from './manage-variables.ts'
import { readFileData, appendFileData } from './module-file-tools.ts'
import { recordAccess, manageRecords, type MemoryStateObservation } from './record-operations.ts'

const parameters = {
  moduleId: MODULE_ID_PARAM,
  resource: { type: 'string', enum: ['record', 'file', 'variable'] },
  path: { type: 'string' }, scope: { type: 'string', enum: ['session', 'module', 'global'] }, key: { type: 'string' },
  targetId: { type: 'string' }, type: { type: 'string' },
} as const

const object = { type: 'object', additionalProperties: true } as const
const results = {
  moduleId: { type: 'string' }, scope: { type: 'string' }, enabled: { type: 'boolean' }, revisions: variableRevisions,
  key: { type: 'string' }, value: { type: 'json' }, source: { type: 'json' }, path: { type: 'string' },
  sessionId: { type: 'string' }, entry: object, reference: { type: 'json' }, assistedConsolidation: { type: 'json' },
} as const

export function registerDataTools(
  ctx: Context, host: Pick<ModuleToolHost, 'target'>, observe?: MemoryStateObservation,
  sessions?: () => SessionVariableOwner | undefined, knowledge?: () => MemoryKnowledgeOwner | undefined,
): () => void {
  const fiber = ctx.inject(['tools'], toolsCtx => {
    const usage = new WeakMap<Agent['session'], number>()
    const offTurn = toolsCtx.on('session/event', (session, event) => {
      if (event.type === 'turn/start') usage.set(session, 0)
    }, { global: true })
    const offRead = toolsCtx.tools.register(defineTool({
      name: MODULE_TOOL_NAMES.dataRead,
      description: [
        '读取或检索模块数据。resource=file 传 path 读取 memory.md、assets/ 或 data/ 文件。resource=variable 传 scope，list 可用 query 匹配键或值，get 传 key，写入前保留 revisions。',
        '默认 resource=record。list 按 type、query 或 targetId 查历史，view=pending 查未结。supersededBy、invalidatedBy、closedBy 指向后续记录。',
        'recall 加 query 查有效记录，resume 查交接和未结，最多三条。detail 加 targetId 看摘要和来源，reference 可交给 open_reference。三种操作每轮合计 8 KiB，完整数据用 list 查。',
        'status 查状态、版本和整理进度。check 只读诊断，可用 includeUpgrade 展开升级候选。pending 查待整理记录及 consolidationRevision，limit 为 1–50。分页保持筛选条件和 limit，传 cursor=nextCursor。',
      ].join('\n'),
      parameters: {
        ...parameters, action: { type: 'string', enum: DATA_READ_ACTIONS },
        view: { type: 'string', enum: ['history', 'pending', 'open', 'pending-review'] },
        query: { type: 'string' }, cursor: { type: 'string' }, limit: { type: 'integer' }, includeUpgrade: { type: 'boolean' },
      },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: {
          ...results, content: { type: 'string' }, bytes: { type: 'integer' }, variables: object, sources: object,
          entries: { type: 'array', items: object }, total: { type: 'integer' }, nextCursor: { type: 'string' },
          initialized: { type: 'boolean' }, revision: { type: 'string' }, consolidationRevision: { type: 'string' },
          observation: { type: 'json' }, knowledge: object, recording: object,
        } },
        render: (args, value) => {
          const compact = args.action === 'status' || args.action === 'check'
          const text = compact ? JSON.stringify(value, (key, item) =>
            ['attempts', 'backlog', 'omitted'].includes(key) && Array.isArray(item) ? item.length : item) : value.content ?? JSON.stringify(value)
          return [{ type: 'text', text }]
        },
      },
      execute: async ({ resource = 'record', action, moduleId, ...input }, exec) => {
        if (resource === 'file') {
          if (!input.path || action !== undefined && action !== 'read') throw new Error('读取文件需要 path，可省略 action')
          return readFileData(host, { ...input, moduleId, path: input.path }, exec)
        }
        if (resource === 'variable') {
          const { scope, query, ...rest } = input
          if (!scope || action !== 'list' && action !== 'get') throw new Error('读取变量需要 scope 和 list 或 get')
          return runVariables(host, sessions, { ...rest, moduleId, scope, action }, exec, query)
        }
        const access = recordAccess(host, knowledge, exec, moduleId)
        if (action === 'status' || action === 'check' || action === 'pending') return manageRecords(ctx, observe, access, action, input)
        const { target, session, owner, visibleIds } = access
        if (knowledge && !owner) throw new Error('模块记录服务不可用')
        if (action === 'list') {
          if (Object.keys(input).some(key => !['limit', 'type', 'view', 'cursor', 'query', 'targetId'].includes(key))) throw new Error('记录列表参数无效')
          return readMemoryLedger(target.dir, input, visibleIds())
        }
        let request: RecallRequest
        if (action === 'recall' && input.query?.trim() && Buffer.byteLength(input.query) <= 8192) request = { action, query: input.query }
        else if (action === 'detail' && input.targetId && /^[a-f0-9]{64}$/.test(input.targetId)) request = { action, targetId: input.targetId }
        else if (action === 'resume') request = { action }
        else throw new Error('读取记录需要 action，recall 需要非空 query（最多 8 KiB），detail 需要有效 targetId')
        if (Object.keys(input).some(key => !Object.hasOwn(request, key))) throw new Error('记录查询包含无关字段')
        const result = owner ? owner.recall(target.dir, target.id, request) : recallMemory(memoryView(target.dir), target.id, request)
        const used = usage.get(session)
        if (used !== undefined) {
          const bytes = used + Buffer.byteLength(JSON.stringify(result))
          if (bytes > 8192) throw new Error('本轮记录查询已达 8 KiB，请在下一轮继续')
          usage.set(session, bytes)
        }
        return result
      },
    }))
    const offWrite = toolsCtx.tools.register(defineTool({
      name: MODULE_TOOL_NAMES.dataWrite,
      description: [
        '写入模块数据。resource=file 传 path 向 memory.md 或 data/ 追加 content 文本或 entry 对象。resource=variable 传 scope、key 和expectedRevisions（传入 read_data 返回的 revisions），set 传字符串 value，delete 删除当前范围的值。',
        '默认 resource=record。append 传自定义分类 type、正文 text，可附 JSON 数据 data、出处 ref。作者和时间由宿主提供。pending=true 标记未结，handoff=true 标记交接。',
        'append 附 targetId 替代旧记录，另附 invalidate=true 使其失效。close 传 targetId、结果 outcome 和原因 reason 收口。',
        'consolidate 提交 text 和 refs，至少引用一条待整理 entryId，expectedRevision 取 pending 的 consolidationRevision。用 publication 核对进度。assist 请求辅助整理。',
        'learn 提交 text、自定义分层 layer 和记录 ref，可用 refs 补充来源，previous 指定替换的同层条目 ID。expectedRevision 取 status 的 knowledge.learningRevision。assessment.decision=adopt 时采纳，其余保留为候选。',
      ].join('\n'),
      parameters: {
        ...parameters, action: { type: 'string', enum: DATA_WRITE_ACTIONS },
        content: { type: 'string' }, entry: object, value: { type: 'string' }, expectedRevisions: object,
        outcome: { type: 'string' }, reason: { type: 'string' }, data: { type: 'json' },
        pending: { type: 'boolean' }, handoff: { type: 'boolean' }, invalidate: { type: 'boolean' },
        text: { type: 'string' }, '概要': { type: 'string' }, ref: { type: 'string' },
        layer: { type: 'string' }, previous: { type: 'string' }, assessment: { type: 'json' },
        expectedRevision: { type: 'string' }, refs: { type: 'array', items: { type: 'string' } },
      },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: {
          ...results, appended: { type: 'boolean' }, persisted: { type: 'boolean' }, publicationSuppressed: { type: 'boolean' },
          publicationPending: { type: 'boolean' }, publicationError: { type: 'string' }, derived: object, publication: { type: 'json' }, learning: { type: 'json' },
        } },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async ({ resource = 'record', action, moduleId, ...input }, exec) => {
        if (resource === 'file') {
          if (!input.path || action !== undefined && action !== 'append') throw new Error('追加文件需要 path，可省略 action')
          return appendFileData(host, { ...input, moduleId, path: input.path }, exec)
        }
        if (resource === 'variable') {
          if (!input.scope || action !== 'set' && action !== 'delete') throw new Error('写入变量需要 scope 和 set 或 delete')
          return runVariables(host, sessions, { ...input, moduleId, scope: input.scope, action }, exec)
        }
        const access = recordAccess(host, knowledge, exec, moduleId)
        if (action === 'learn' || action === 'consolidate' || action === 'assist') return manageRecords(ctx, observe, access, action, input)
        if (action !== 'append' && action !== 'close') throw new Error('请选择写入记录的操作')
        const { agent, target, session, owner, verify, visibleIds } = access
        if (knowledge && !owner) throw new Error('模块记录服务不可用')
        const commit = (origin?: ContinuitySource) => {
          verify()
          const caller = { sessionId: session.id, signal: exec.signal, origin, visibleIds }
          if (action === 'close') {
            const { targetId, outcome, reason } = input
            if (!targetId || !outcome || !reason) throw new Error('收口需要 targetId、outcome 与 reason')
            return closeMemoryLedger(target.dir, { ...input, targetId, outcome, reason }, caller)
          }
          if (!input.type) throw new Error('追加账本需要 type')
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
    return () => { offTurn(); offRead(); offWrite(); clearLedgerIndex() }
  })
  return () => { void fiber.dispose() }
}
