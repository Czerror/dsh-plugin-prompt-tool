import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { MODULE_ID_PARAM } from './module-tool-target.ts'
import type { ModuleToolHost } from './module-tool-target.ts'
import { markSoulState, readSoulState } from '../host/soul-state.ts'
import { MODULE_TOOL_NAMES } from '../shared/capabilities/module-configuration.ts'
import type { SessionVariableOwner } from '../host/session-variables.ts'
import { readModuleVariables } from '../host/module-variables.ts'
import { captureSoulPermissions } from './soul-knowledge.ts'
import type { SoulKnowledgeOwner } from '../host/soul-knowledge.ts'
import { SOUL_SELF_SERVICE } from '../engine/service-names.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'

type Observation = string | number | boolean | null | Observation[] | { [key: string]: Observation }
export interface SoulStateObservation {
  status: (exec: ToolExecution, moduleId: string) => Observation | Promise<Observation>
  check: (exec: ToolExecution, moduleId: string, includeUpgrade?: boolean) => Observation | Promise<Observation>
}

export function registerManageSoulTool(ctx: Context, host: Pick<ModuleToolHost, 'target'>, observe: SoulStateObservation | undefined, sessions: () => SessionVariableOwner | undefined, knowledge?: () => SoulKnowledgeOwner | undefined): () => void {
  const sessionOwner = (): SessionVariableOwner => {
    const owner = sessions?.()
    if (owner === undefined) throw new Error('会话变量持久化依赖不可用，不能读取当前状态')
    return owner
  }
  const fiber = ctx.inject(['tools'], toolsCtx => toolsCtx.tools.register(defineTool({
    name: MODULE_TOOL_NAMES.soulState,
    description: [
      'status 读取当前会话的 Soul 状态、版本和辅助整理进度，包括生成、发布、取消、失败及预算。knowledge.state=bound 表示已授权；若此时 knowledge.continuity.enabled=false，记录已暂停，可查 pending，不提交学习或整理。需用户操作时转达 knowledge.continuity.guidance。',
      'check 只读诊断，不刷新索引。已启用维护时，受控写账登记成功后由宿主等待写入会话空闲再刷新。按需检索命中不代表索引已刷新。仅 knowledge.state=unbound 时可用 includeUpgrade=true 查看完整升级候选。',
      'mark 用 text 记录短状态，expectedRevision 取 status 返回的 revision，无版本时传 null。记录时间不代表实际活动时间，也不关闭账本事项。',
      '整理先用 pending 取当前授权的待整理记录、总数和 consolidationRevision。limit 为 1–50，默认 20，翻页时保持 limit 并传 cursor=nextCursor。需要详情用 soul_ledger detail。',
      '按主题用 consolidate 提交 text 和 refs。refs 至少含一个待整理 entryId，可补充已授权来源或已发布摘要。expectedRevision 用生成前的 consolidationRevision。仅 published 生效，candidate 只保存，no-work 表示本批未命中。按 publication.processed 和 remaining 核对进度。发布后使用新版本，重新查询从首页开始。直接整理不额外调用模型。',
      'learn 提交 text 和 layer，在 ref 中填写正式记录的 entryId。expectedRevision 取 knowledge.learningRevision。previous 可指定要替换的同层学习条目 ID。核心和锁定项仅保存为候选，由用户通过 /prompt-tool knowledge 确认。不能自行指定作者或确认。',
      '明确的长期用户反馈可标 basis=explicit-long-term，符合条件时一条即可自动采纳。推断用 basis=inference，可用 refs 补充正式条目或已发布摘要。推断自动采纳须有至少两次独立经历支持，评估为 adopt 且无未解反证。同源摘要不重复计数。不得把推断称为用户意见，也不得将局部经历推广到全局。',
      'assessment 包含 decision（adopt 或 candidate）、reason（采纳、替代或保留的依据及反证处理）、unresolved（是否有未解反证）和 counterRefs（反证引用数组）。不确定时保留 candidate。',
      'assist 手动请求一次无工具辅助整理，与规则派遣在同一根用户回合内只启动一次。自动派遣可连续处理多批。立即返回请求状态，不刷新索引。用 status 核对发布结果。不接受自报来源或用量。',
    ].join('\n'),
    parameters: {
      moduleId: MODULE_ID_PARAM, action: { type: 'string', enum: ['status', 'mark', 'check', 'pending', 'consolidate', 'learn', 'assist'], required: true },
      limit: { type: 'integer' }, cursor: { type: 'string' },
      layer: { type: 'string', enum: ['expression', 'judgment', 'experience', 'core', 'locked'] }, ref: { type: 'string' }, previous: { type: 'string' },
      basis: { type: 'string', enum: ['explicit-long-term', 'inference'] },
      assessment: { type: 'json' },
      text: { type: 'string' }, expectedRevision: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      refs: { type: 'array', items: { type: 'string' } },
      includeUpgrade: { type: 'boolean' },
    },
    output: { schema: { type: 'object', additionalProperties: false, properties: {
      sessionId: { type: 'string' }, revision: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      mark: { oneOf: [{ type: 'null' }, { type: 'object', additionalProperties: false, properties: { text: { type: 'string' }, recordedAt: { type: 'string' } } }] },
      observation: { type: 'json' },
      knowledge: { type: 'json' },
      recording: { type: 'json' },
      entries: { type: 'array', items: { type: 'object', properties: {
        entryId: { type: 'string', required: true }, type: { type: 'string', required: true }, recordedAt: { type: 'string', required: true },
        topic: { type: 'string' }, summary: { type: 'string', required: true },
      }, additionalProperties: false } },
      total: { type: 'integer' }, nextCursor: { type: 'string' }, consolidationRevision: { type: 'string' },
      publication: { type: 'json' },
      learning: { type: 'json' },
      assistedConsolidation: { type: 'json' },
      persisted: { type: 'boolean' }, publicationSuppressed: { type: 'boolean' },
    } }, render: (args, value) => {
      const compact = args.action === 'status' || args.action === 'check'
      const text = compact ? JSON.stringify(value, (key, item) =>
        ['attempts', 'backlog', 'omitted'].includes(key) && Array.isArray(item) ? item.length : item) : JSON.stringify(value)
      return [{ type: 'text', text }]
    } },
    execute: async (args, exec) => {
      const fields = args.action === 'pending' ? ['limit', 'cursor'] : ['text', 'expectedRevision', 'includeUpgrade', 'refs', 'layer', 'ref', 'previous', 'basis', 'assessment']
      if (Object.keys(args).some(key => !['moduleId', 'action', ...fields].includes(key))) throw new Error('Soul状态请求含未知字段，不能指定其他会话')
      if (args.includeUpgrade !== undefined && (typeof args.includeUpgrade !== 'boolean' || args.action !== 'check')) throw new Error('只有check接受布尔includeUpgrade')
      exec.signal.throwIfAborted()
      const target = host.target(exec, args.moduleId), sessionId = exec.agent?.session.id
      if (!sessionId) throw new Error('Soul状态缺少实际会话身份')
      const readOnly = args.action === 'pending' || args.action === 'status' || args.action === 'check'
      const { permissions, verify } = captureSoulPermissions(exec.agent, target.id, readOnly ? ['overview', 'memory'] : undefined)
      if (args.action === 'pending') {
        if (!permissions.overview || permissions.memory === 'none') throw new Error('未获准读取 Soul 待整理记录')
        const owner = knowledge?.()
        if (!owner) throw new Error('共享记忆持久状态不可用')
        const page = await owner.pendingPage({ directory: target.dir, sessionId, permissions }, args, exec.signal, () => {
          verify()
          if (knowledge?.() !== owner || host.target(exec, args.moduleId).dir !== target.dir || exec.agent?.session.id !== sessionId) throw new Error('Soul 待整理来源或会话已变化')
        })
        return { sessionId, ...page }
      }
      if (args.action === 'learn') {
        if (permissions.learn === 'deny') throw new Error('未获准提交学习')
        const owner = knowledge?.()
        if (!owner) throw new Error('共享记忆持久状态不可用')
        const assertAuthorized = () => {
          exec.signal.throwIfAborted()
          verify()
          if (knowledge?.() !== owner || host.target(exec, args.moduleId).dir !== target.dir || exec.agent?.session.id !== sessionId) throw new Error('学习来源或会话已变化')
        }
        const learning = await owner.learn(target.dir, sessionId, { text: args.text as string, layer: args.layer as string, ref: args.ref as string, expectedRevision: args.expectedRevision as string, ...(args.refs === undefined ? {} : { refs: args.refs as string[] }), ...(args.assessment === undefined ? {} : { assessment: args.assessment as Parameters<SoulKnowledgeOwner['learn']>[2]['assessment'] }), ...(args.basis === undefined ? {} : { basis: args.basis as string }), ...(args.previous === undefined ? {} : { previous: args.previous as string }) }, exec.signal, assertAuthorized, permissions)
        return { sessionId, learning: learning as Observation }
      }
      if (args.layer !== undefined || args.ref !== undefined || args.previous !== undefined || args.basis !== undefined || args.assessment !== undefined) throw new Error('只有learn接受学习字段')
      const assisted = ctx.get(SOUL_SELF_SERVICE) as { requestAssisted?: (id: string, agent: Agent) => Promise<Record<string, unknown>>; assistedStatus?: (id: string, agent: Agent) => Record<string, unknown> } | undefined
      if (args.action === 'assist') {
        if (args.text !== undefined || args.expectedRevision !== undefined || args.refs !== undefined || !exec.agent || !assisted?.requestAssisted) throw new Error('辅助整理只接受当前真实会话和模块，不接受自报材料或预算')
        return { sessionId, assistedConsolidation: await assisted.requestAssisted(target.id, exec.agent) as Observation }
      }
      if (args.refs !== undefined && args.action !== 'consolidate') throw new Error('refs 仅限学习或整理')
      if (args.action === 'consolidate') {
        if (!permissions.consolidate) throw new Error('未获准直接整理')
        const owner = knowledge?.()
        if (!owner) throw new Error('共享记忆持久状态不可用')
        const assertAuthorized = () => {
          exec.signal.throwIfAborted()
          verify()
          if (knowledge?.() !== owner || host.target(exec, args.moduleId).dir !== target.dir || exec.agent?.session.id !== sessionId) throw new Error('整理来源或会话已变化')
        }
        const publication = await owner.consolidate(target.dir, sessionId, { text: args.text as string, refs: args.refs as string[], expectedRevision: args.expectedRevision as string }, exec.signal, assertAuthorized, permissions)
        return { sessionId, publication: publication as Observation }
      }
      if (args.action === 'mark') {
        if (!permissions.append) throw new Error('未获准标记状态')
        const owner = sessionOwner()
        const assertAuthorized = () => {
          exec.signal.throwIfAborted()
          verify()
          if (sessionOwner() !== owner) throw new Error('会话变量来源已变化')
          if (host.target(exec, args.moduleId).dir !== target.dir || exec.agent?.session.id !== sessionId) throw new Error('Soul状态来源或会话已变化')
          if (!readModuleVariables(target.dir).enabled) throw new Error('模块变量已关闭，不能写入mark')
        }
        assertAuthorized()
        const saved = await markSoulState(target.dir, sessionId, { text: args.text, expectedRevision: args.expectedRevision }, exec.signal, owner, assertAuthorized)
        try { assertAuthorized() }
        catch { return { sessionId, revision: saved.revision, persisted: true, publicationSuppressed: true } }
        return { sessionId, ...saved }
      }
      if (args.action !== 'status' && args.action !== 'check') throw new Error('Soul状态action无效')
      if (args.text !== undefined || args.expectedRevision !== undefined) throw new Error('Soul状态读取不接受写入字段')
      const assertUpgradeAllowed = () => {
        verify()
        if (!permissions.overview) throw new Error('未获准读取 Soul 状态')
        if (args.includeUpgrade && permissions.memory !== 'global') throw new Error('未获准读取完整升级候选')
        if (!args.includeUpgrade || !knowledge) return
        const owner = knowledge()
        if (!owner || owner.status(target.dir).state !== 'unbound') throw new Error('模块已有受控记忆或授权不可用，模型不能展开完整升级正文；请使用用户升级入口')
      }
      assertUpgradeAllowed()
      const observation = observe ? await observe[args.action](exec, target.id, args.includeUpgrade) : undefined
      assertUpgradeAllowed()
      exec.signal.throwIfAborted()
      if (host.target(exec, args.moduleId).dir !== target.dir || exec.agent?.session.id !== sessionId) throw new Error('Soul状态来源或会话已变化')
      const owner = knowledge?.(), access = owner?.status(target.dir, sessionId)
      const read = () => {
        verify()
        const { binding: _binding, ...summary } = access ?? { state: 'unavailable', reason: '共享记忆持久状态不可用' }
        const recording = access?.state === 'bound' ? { ...owner!.recording(target.dir, sessionId), pending: owner!.pendingCount(target.dir) ?? 0 } : { persisted: 0, pending: 0, derivedFailed: 0 }
        const assistedConsolidation = exec.agent && assisted?.assistedStatus?.(target.id, exec.agent) as Observation
        const state = readSoulState(target.dir, sessionId, sessionOwner())
        return { sessionId, revision: state.revision, mark: permissions.memory === 'none' ? null : state.mark, knowledge: summary, recording,
          ...(assistedConsolidation === undefined ? {} : { assistedConsolidation }), ...(observation === undefined ? {} : { observation }) }
      }
      return access?.state === 'bound' ? owner!.withMemory([{ directory: target.dir, sessionId, permissions }], exec.signal, read) : read()
    },
  })))
  return () => { void fiber.dispose() }
}
