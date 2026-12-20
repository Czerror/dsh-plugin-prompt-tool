import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SOUL_SELF_SERVICE } from '../engine/service-names.ts'
import { MODULE_TOOL_NAMES } from '../shared/capabilities/module-configuration.ts'
import { MODULE_ID_PARAM } from './module-tool-target.ts'
import type { ModuleToolHost } from './module-tool-target.ts'
import { appendSoulLedger, closeSoulLedger, clearLedgerIndex, readSoulLedger, SOUL_LEDGER_TYPES } from '../host/soul-ledger.ts'
import { recallProject } from '../host/soul-recall.ts'
import type { RecallRequest } from '../host/soul-recall.ts'
import { captureSoulPermissions } from './soul-knowledge.ts'
import type { SoulKnowledgeOwner, ContinuitySource } from '../host/soul-knowledge.ts'
import { revisionOf } from '../host/module-write.ts'
import { resolveLedgerPath } from '../host/capability-resources.ts'
import { join } from 'node:path'

export function registerSoulLedgerTools(ctx: Context, host: Pick<ModuleToolHost, 'target'>, knowledge?: () => SoulKnowledgeOwner | undefined): () => void {
  const fiber = ctx.inject(['tools'], toolsCtx => {
    const usage = new WeakMap<Agent['session'], number>()
    const offTurn = toolsCtx.on('session/event', (session, event) => {
      if (event.type === 'turn/start') usage.set(session, 0)
    }, { global: true })
    const offGate = toolsCtx.on('tools/pre-execute', async (exec, next) => {
      const decision = await next()
      const args = exec.arguments as Record<string, unknown> | null
      if (decision.kind !== 'allow' || exec.name !== MODULE_TOOL_NAMES.soulLedger || args?.action !== 'append' || args?.type !== 'lead') return decision
      exec.signal.throwIfAborted()
      return { kind: 'ask', reason: '变更 soul 账本主导会话，需要用户明确指定' }
    })
    const offTool = toolsCtx.tools.register(defineTool({
    name: MODULE_TOOL_NAMES.soulLedger,
    description: [
      '读取、追加或逐项收口目标模块的账本。重要决定、长期反馈、完成事项和保留问题应实际写入，未写入不得声称已记住。作者、时间和受控来源由真实会话提供。',
      '已绑定时先用 recall 加 query 查同一知识库的正式记忆（最多三条），明确续做用 resume 查最近交接与未结。detail 加 targetId 读取命中 id 的详情，核对出处时将 reference 原样交给 open_reference。三种操作每轮合计 8 KiB。',
      'list 默认读取最近的历史记录，query 按主题、概要、出处、理由、重议条件或位置查找，targetId 精确查一条。用 supersededBy 或 invalidatedBy 的 ID 回查取代或失效记录。仅展示已授权记录，未标记不代表仍有效。',
      'view=pending 列出未收口的 promise 和 shelved，包含 open 和 pending-review。各视图保持筛选条件和 limit 不变，将 nextCursor 传给 cursor 翻页。',
      'append 需传 type，text 和概要二选一。ref 填证据出处。只有用户明确指定主导会话并提供依据时才可写入 lead，须附 ref。写入结果中 derived.state=pending 表示已保存、待整理。',
      'decision 决定、rejection 否决、artifact 成果均需 topic 和 ref。否决需 reason，可填 revisit 重议条件。成果需 location 位置，本工具不核实文件。取代同范围原件时附 targetId。失效用 invalidate，附 targetId、ref 并在概要说明原因。',
      'close 需传 targetId、outcome（completed 或 cancelled）和非空 reason。只有当前 lead 可写入或收口 promise。shelved 可由原作者或当前 lead 收口。',
    ].join('\n'),
    parameters: {
      moduleId: MODULE_ID_PARAM,
      action: { type: 'string', enum: ['list', 'recall', 'resume', 'detail', 'append', 'close'], required: true },
      targetId: { type: 'string' }, outcome: { type: 'string', enum: ['completed', 'cancelled'] }, reason: { type: 'string' },
      type: { type: 'string', enum: [...SOUL_LEDGER_TYPES, 'close'] },
      view: { type: 'string', enum: ['history', 'pending', 'open', 'pending-review'] }, cursor: { type: 'string' },
      query: { type: 'string' }, topic: { type: 'string' }, revisit: { type: 'string' }, location: { type: 'string' },
      text: { type: 'string' }, '概要': { type: 'string' }, ref: { type: 'string' }, feel: { type: 'string' }, limit: { type: 'integer' },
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
      const { permissions, verify } = captureSoulPermissions(exec.agent, target.id)
      const revise = action === 'close' || action === 'append' && (input.targetId !== undefined || input.type === 'invalidate')
      const writing = action === 'append' || action === 'close'
      if (writing && !(revise ? permissions.revise : permissions.append)) throw new Error('未获准写入或修订 Soul 账本')
      const controlled = knowledge?.()?.bindingState(target.dir) !== 'unbound' && !!knowledge
      if (!writing && (permissions.memory === 'none' || !controlled && permissions.memory !== 'global')) throw new Error('未获准读取 Soul 账本')
      if (action === 'recall' || action === 'resume' || action === 'detail') {
        const owner = knowledge?.(), session = exec.agent?.session
        if (!owner || !controlled || !session) throw new Error('项目记忆需要绑定知识库及真实会话')
        let request: RecallRequest
        if (action === 'recall' && input.query?.trim() && Buffer.byteLength(input.query) <= 8192) request = { action, query: input.query }
        else if (action === 'detail' && input.targetId && /^[a-f0-9]{64}$/.test(input.targetId)) request = { action, targetId: input.targetId }
        else if (action === 'resume') request = { action }
        else throw new Error('recall 需要非空 query（最多 8 KiB），detail 需要有效 targetId')
        if (Object.keys(input).some(key => !Object.hasOwn(request, key))) throw new Error('项目记忆读取包含无关字段')
        return owner.withProject([{ directory: target.dir, sessionId: session.id, permissions }], exec.signal, () => {
          if (knowledge?.() !== owner || host.target(exec, moduleId).dir !== target.dir || exec.agent?.session !== session) throw new Error('项目记忆授权已变化')
          verify()
          const result = recallProject(owner, target.dir, target.id, session.id, request)
          const used = usage.get(session)
          if (used !== undefined) {
            const bytes = used + Buffer.byteLength(JSON.stringify(result))
            if (bytes > 8192) throw new Error('本轮项目记忆读取已达 8 KiB，请在下一轮继续')
            usage.set(session, bytes)
          }
          return result
        })
      }
      const save = async (commit: (origin?: ContinuitySource, authorizedIds?: () => ReadonlySet<string>) => ReturnType<typeof appendSoulLedger>) => {
        if (!controlled) return committed(commit())
        const owner = knowledge?.(), runtime = ctx.get(SOUL_SELF_SERVICE) as {
          admit?: (id: string, agent: Agent) => Promise<void>
          assertParticipating?: (id: string, agent: Agent) => string
          recorded?: (id: string, agent: Agent, operation: string, entryId: string, programCallId?: string) => void
        } | undefined
        if (!owner || !exec.agent || !runtime?.admit) throw new Error('受控账本需要实际Soul装配及持久来源')
        await runtime.admit(target.id, exec.agent)
        const operation = revisionOf(JSON.stringify([exec.agent.session.id, exec.callId]))
        const result = await owner.record(target.dir, exec.agent.session.id, operation, origin => {
          verify()
          if (knowledge?.() !== owner || host.target(exec, moduleId).dir !== target.dir) throw new Error('账本来源已变化')
          runtime.assertParticipating?.(target.id, exec.agent!)
          const authorizedIds = () => new Set(owner.records(target.dir, exec.agent!.session.id).map(row => row.entryId))
          return commit(origin, authorizedIds)
        }, exec.signal, permissions)
        if (result.reference) runtime.recorded?.(target.id, exec.agent, operation, result.reference.entryId, exec.parent && exec.rootCallId)
        return result
      }
      const committed = (result: ReturnType<typeof appendSoulLedger>) => {
        try {
          const owner = ctx.get?.(SOUL_SELF_SERVICE) as { committed?: (id: string, agent: Agent) => { state: string } } | undefined
          const derived = exec.agent && owner?.committed?.(target.id, exec.agent)
          return { ...result, ...(derived ? { derived } : {}) }
        } catch { return { ...result, derived: { state: 'failed', error: '账本已保存，通知失败。用 manage_soul check 核对，勿重复写入。' } } }
      }
      if (action === 'close') {
        const { targetId, outcome, reason } = input
        if (!targetId || !outcome || !reason) throw new Error('收口需要 targetId、outcome 与 reason')
        return save((origin, authorizedIds) => closeSoulLedger(target.dir, { ...input, targetId, outcome, reason }, { sessionId: exec.agent?.session.id, signal: exec.signal, origin, authorizedIds }))
      }
      if (action === 'list') {
        if (Object.keys(input).some(key => !['limit', 'type', 'view', 'cursor', 'query', 'targetId'].includes(key))) throw new Error('读取账本不接受写入字段')
        if (knowledge) {
          const owner = knowledge()
          if (!owner) throw new Error('知识来源授权持久状态不可用')
          if (controlled) {
            const session = exec.agent?.session
            if (!session) throw new Error('读取受控账本需要真实会话')
            return owner.withProject([{ directory: target.dir, sessionId: session.id, permissions }], exec.signal, () => {
              verify()
              const allowed = new Set(owner.records(target.dir, session.id).map(row => row.entryId))
              if (permissions.memory === 'global' && (input.view ?? 'history') === 'history' && session.header.origin !== 'subagent' && !session.header.delegationDepth) {
                for (const id of owner.legacyIds(target.dir, session.id)) allowed.add(id)
              }
              if (!allowed.size) throw new Error('旧账本待归类，无受控账本来源')
              return readSoulLedger(target.dir, input, allowed)
            })
          }
          owner.assertFile(target.dir, join(target.dir, resolveLedgerPath(target.dir)), exec.agent?.session.id)
        }
        return readSoulLedger(target.dir, input)
      }
      const { type } = input
      if (!type) throw new Error('追加账本需要 type')
      if (type === 'lead' && !input.ref?.trim()) throw new Error('lead 必须提供用户指定主导的 ref')
      return save((origin, authorizedIds) => appendSoulLedger(target.dir, { ...input, type }, { sessionId: exec.agent?.session.id, signal: exec.signal, origin, authorizedIds }))
    },
    }))
    return () => { offTurn(); offGate(); offTool(); clearLedgerIndex() }
  })
  return () => { void fiber.dispose() }
}
