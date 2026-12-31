import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session-search'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { MODULE_ID_PARAM } from './module-tool-target.ts'
import type { ModuleToolHost } from './module-tool-target.ts'
import { createModuleRetrieval, isRetrievalUserEvent, retrievalEventRevision } from '../host/module-retrieval.ts'
import type { LoadRetrievalSession, RetrievalReference } from '../host/module-retrieval.ts'
import { MODULE_TOOL_NAMES } from '../shared/capabilities/module-configuration.ts'
import { assertSoulFileAccess, captureSoulPermissions } from './soul-knowledge.ts'
import type { SoulKnowledgeOwner } from '../host/soul-knowledge.ts'
import { resolveModuleReadPath } from '../host/module-file-path.ts'
import { importHostPackage } from '../engine/host-package.ts'

const { AgentToolRegistry } = await importHostPackage('@deepseek-ai/dsh-tools/pipeline')

interface RetrievalConfig { paths: readonly string[]; sessions: readonly string[]; synonymsFile?: string }
interface RetrievalMount { agent: Agent; sourceModuleId: string; sourceModuleDir: string }
interface RetrievalStatus {
  state: 'unauthorized' | 'unbuilt' | 'refreshing' | 'ready' | 'stale' | 'failed'
  observedAt?: string
  files?: number
  sessions?: number
  events?: number
}

async function indexedSessions(agent: Agent, query: string, ids: string[], allowed: ReadonlyMap<string, ReadonlyMap<number, unknown>> | undefined, signal?: AbortSignal) {
  const historical = ids.filter(id => id !== agent.session.id)
  if (historical.length < 2) return
  try {
    const search = agent.ctx.get('sessionSearch')
    if (!search) return
    const capabilities = search.capabilities()
    if (!capabilities.enabled) return
    const result = await search.search({
      query, fields: ['prompt', 'response', 'tool-result'],
      includeSessionIds: historical.map(id => id as Agent['session']['id']),
      limit: Math.min(historical.length, capabilities.maxLimit),
    }, { signal })
    if (!result.complete || !result.items.length) return
    const preferred = new Set<string>()
    for (const { sessionId, match } of result.items) {
      if (match.seq !== null && (!allowed || allowed.get(sessionId)?.has(match.seq))) preferred.add(sessionId)
    }
    if (!preferred.size) return
    const rank = (id: string) => id === agent.session.id ? 0 : preferred.has(id) ? 1 : 2
    return ids.toSorted((a, b) => rank(a) - rank(b))
  } catch {
    signal?.throwIfAborted()
    return
  }
}

function registerSourceRetrievalTools(
  agent: Agent,
  sourceHint: () => string,
  retrievalOf: (exec: ToolExecution, moduleId: string | undefined) => ReturnType<typeof createModuleRetrieval>,
): () => void {
  const tools = agent.ctx.get('tools')
  if (tools === undefined) throw new Error('检索工具注册需要 tools 服务')
  const registry = new AgentToolRegistry()
  const search = defineTool({
    name: MODULE_TOOL_NAMES.search,
    description: '检索目标模块已授权的文件、账本或会话。默认搜索须提供非空 query，最长 1024 字符。mode=timeline 可省略 query，仅此模式支持 since、until 和 cursor。limit 为 1–50 的整数，默认 20。翻页时保持查询条件和 limit 不变，将 nextCursor 传给 cursor。将命中项的 reference 原样交给 open_reference 可读取对应原文。',
    parameters: { moduleId: MODULE_ID_PARAM, query: { type: 'string' }, mode: { type: 'string', enum: ['search', 'timeline'] }, since: { type: 'string' }, until: { type: 'string' }, cursor: { type: 'string' }, limit: { type: 'number' } },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      if (Object.keys(args).some(key => !['moduleId', 'query', 'mode', 'since', 'until', 'cursor', 'limit'].includes(key))) throw new Error('检索请求含未知字段')
      exec.signal?.throwIfAborted()
      const value = await retrievalOf(exec, args.moduleId).search({ query: args.query, mode: args.mode, since: args.since, until: args.until, cursor: args.cursor, limit: args.limit }, exec.signal)
      exec.signal?.throwIfAborted()
      retrievalOf(exec, args.moduleId)
      return value
    },
  })
  registry.register({
    ...search,
    get description() { return `${sourceHint()}。${search.description}` },
  })
  registry.register(defineTool({
    name: MODULE_TOOL_NAMES.open,
    description: '读取 search_sources 命中项或 soul_ledger detail 的出处原文。使用相同的 moduleId，原样传入 reference。每次读取都重新核验来源授权与版本，引用本身不授予访问权限。',
    parameters: { moduleId: MODULE_ID_PARAM, reference: { type: 'object', additionalProperties: true, required: true } },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      if (Object.keys(args).some(key => !['moduleId', 'reference'].includes(key))) throw new Error('回取请求含未知字段')
      exec.signal?.throwIfAborted()
      const value = await retrievalOf(exec, args.moduleId).open(args.reference as unknown as RetrievalReference, exec.signal)
      exec.signal?.throwIfAborted()
      retrievalOf(exec, args.moduleId)
      return value
    },
  }))
  registry.set(agent, [MODULE_TOOL_NAMES.search, MODULE_TOOL_NAMES.open])
  return tools.include(registry)
}

export function createSourceRetrievalProvider(host: Pick<ModuleToolHost, 'target'>, loadSession?: LoadRetrievalSession,
  knowledge?: () => SoulKnowledgeOwner | undefined, readLatestUserSeq?: (agent: Agent) => number | undefined) {
  const latestUserSeq = (agent: Agent) => readLatestUserSeq?.(agent)
    ?? agent.session.snapshotEvents().findLast(isRetrievalUserEvent)?.seq ?? -1
  type Declaration = { config: RetrievalConfig; dir: string }
  type State = { modules: Map<string, Map<symbol, Declaration>>; indexes: Map<string, ReturnType<typeof createModuleRetrieval>>; observations: Map<string, RetrievalStatus>; dispose: () => void }
  const agents = new WeakMap<Agent, State>()
  const moduleStates = new Map<string, Set<State>>()
  const declarationOf = (modules: State['modules'], moduleId: string) => [...(modules.get(moduleId)?.values() ?? [])].at(-1)
  const invalidate = (state: State, moduleId: string): void => {
    const previous = state.observations.get(moduleId)
    state.observations.set(moduleId, { ...previous, state: previous ? 'stale' : 'unbuilt' })
  }
  const retrievalFor = (state: Pick<State, 'modules' | 'indexes'>, moduleId: string, agent: Agent) => {
    let retrieval = state.indexes.get(moduleId)
    if (retrieval === undefined) {
      retrieval = createModuleRetrieval(() => {
        const current = declarationOf(state.modules, moduleId)
        if (!current) throw new Error('检索模块未授权')
        const owner = knowledge?.()
        if (knowledge && !owner) throw new Error('知识来源授权持久状态不可用')
        const bound = owner !== undefined && owner.bindingState(current.dir) !== 'unbound'
        const histories = bound ? owner.histories(current.dir, agent.session.id) : []
        const currentTurn = histories.some(item => item.automatic && item.sessionId === agent.session.id)
          ? latestUserSeq(agent) : -1
        const allowedEvents = new Map<string, Map<number, { versions: Set<string>; automatic: boolean }>>()
        for (const item of histories) {
          let selected = allowedEvents.get(item.sessionId)
          if (!selected) { selected = new Map(); allowedEvents.set(item.sessionId, selected) }
          for (const [index, seq] of item.seqs.entries()) {
            let allowed = selected.get(seq)
            if (!allowed) { allowed = { versions: new Set(), automatic: !!item.automatic }; selected.set(seq, allowed) }
            allowed.automatic &&= !!item.automatic
            allowed.versions.add(item.versions[index]!)
          }
        }
        let documents: ReturnType<SoulKnowledgeOwner['publications']> | undefined
        return { moduleId, dir: current.dir, paths: current.config.paths, sessions: bound ? [...allowedEvents.keys()] : current.config.sessions, synonymsFile: current.config.synonymsFile, session: bound ? undefined : agent.session,
          get knowledge() { return documents ??= bound ? owner.publications(current.dir, agent.session.id) : [] },
          indexedSessions: (query, ids, signal) => indexedSessions(agent, query, ids, bound ? allowedEvents : undefined, signal),
          record: bound ? (id: string) => owner.evidenceRecord(current.dir, agent.session.id, id) : undefined,
          eventAllowed: bound ? (id: string, event: import('../engine/retrieval-reference.ts').RetrievalEvent) => {
            const allowed = allowedEvents.get(id)?.get(event.seq)
            return !!allowed && !(allowed.automatic && id === agent.session.id && event.seq > currentTurn && ['assistant/message', 'tool/result'].includes(event.type)) && allowed.versions.has(retrievalEventRevision(event))
          } : undefined,
          fileAllowed: (path: string) => {
            try {
              assertSoulFileAccess(agent, moduleId, path)
              owner?.assertFile(current.dir, resolveModuleReadPath(current.dir, path, ['assets', 'data'], { allowRootMemory: true }))
              return true
            } catch { return false }
          } }
      }, (id, signal) => {
        const current = declarationOf(state.modules, moduleId)
        if (!current) throw new Error('检索模块未授权')
        const owner = knowledge?.()
        return owner && owner.bindingState(current.dir) !== 'unbound' ? owner.readEvidence(id, signal) : loadSession?.(id, signal) ?? Promise.resolve(undefined)
      }, async (callback, signal, sessionIds) => {
        const current = declarationOf(state.modules, moduleId)
        if (!current) throw new Error('检索模块未授权')
        const owner = knowledge?.()
        const binding = owner?.bindingState(current.dir)
        if (binding === 'unavailable') throw new Error('共享记忆暂不可用，请检查模块和记忆目录')
        if (!owner || binding === 'unbound') return callback()
        const { permissions, verify } = captureSoulPermissions(agent, moduleId, ['memory', 'evidence'])
        const scope = { directory: current.dir, sessionId: agent.session.id, permissions }
        const result = await owner.withEvidence([{ ...scope, sessionIds, search: sessionIds === undefined, reference: sessionIds?.length === 1 }], signal, callback)
        verify()
        return result
      })
      state.indexes.set(moduleId, retrieval)
    }
    return retrieval
  }
  return {
    status(agent: Agent, moduleId: string): RetrievalStatus {
      const state = agents.get(agent)
      if (!state?.modules.has(moduleId)) return { state: 'unauthorized' }
      return { ...state.observations.get(moduleId)! }
    },
    invalidate(agent: Agent, moduleId: string): void {
      const state = agents.get(agent)
      if (state?.modules.has(moduleId)) invalidate(state, moduleId)
    },
    invalidateModule(moduleId: string): void {
      for (const state of moduleStates.get(moduleId) ?? []) invalidate(state, moduleId)
    },
    async refresh(agent: Agent, moduleId: string, signal?: AbortSignal) {
      signal?.throwIfAborted()
      const state = agents.get(agent)
      if (!state?.modules.has(moduleId)) throw new Error('检索模块未授权')
      const declaration = declarationOf(state.modules, moduleId)
      const observation: RetrievalStatus = { ...state.observations.get(moduleId), state: 'refreshing' }
      state.observations.set(moduleId, observation)
      try {
        const result = await retrievalFor(state, moduleId, agent).refresh(signal)
        signal?.throwIfAborted()
        if (agents.get(agent) !== state || declarationOf(state.modules, moduleId) !== declaration) throw new Error('检索来源声明已变化或未授权')
        if (state.observations.get(moduleId) !== observation) throw new Error('检索来源状态已变化，请重新刷新')
        state.observations.set(moduleId, { ...result, observedAt: new Date().toISOString() })
        return result
      } catch (error) {
        if (agents.get(agent) === state && state.observations.get(moduleId) === observation) {
          state.observations.set(moduleId, { ...observation, state: 'failed' })
        }
        throw error
      }
    },
    mount(_ctx: Context, config: RetrievalConfig, options: RetrievalMount): () => void {
      const { agent, sourceModuleId, sourceModuleDir } = options
      if (!agent?.ctx || !sourceModuleId || !sourceModuleDir) throw new Error('检索缺少宿主来源模块身份')
      if (!Array.isArray(config.paths) || config.paths.length > 2048 || config.paths.some(path => typeof path !== 'string')
        || !Array.isArray(config.sessions) || config.sessions.length > 128 || config.sessions.some(id => typeof id !== 'string' || !id || id.length > 256)) throw new Error('检索来源白名单无效或超限')
      if (config.synonymsFile !== undefined && (typeof config.synonymsFile !== 'string' || !config.synonymsFile || config.synonymsFile.length > 1024)) throw new Error('检索近义表路径无效')
      let state = agents.get(agent)
      if (state === undefined) {
        const modules = new Map<string, Map<symbol, Declaration>>()
        const indexes = new Map<string, ReturnType<typeof createModuleRetrieval>>()
        const observations = new Map<string, RetrievalStatus>()
        const sourceHint = () => `当前 Agent 已挂载的检索模块 moduleId：${[...modules.keys()].join('、')}`
        const dispose = registerSourceRetrievalTools(agent, sourceHint, (exec, moduleId) => {
          if (exec.agent !== agent) throw new Error('检索 Agent 未授权')
          const id = moduleId?.trim() ?? ''
          const declaration = declarationOf(modules, id)
          if (!declaration) throw new Error(`检索模块未授权。${sourceHint()}`)
          const target = host.target(exec, id)
          if (target.id !== id || declaration.dir !== target.dir) throw new Error('检索模块未授权')
          return retrievalFor({ modules, indexes }, target.id, agent)
        })
        state = { modules, indexes, observations, dispose }
        agents.set(agent, state)
      }
      let declarations = state.modules.get(sourceModuleId)
      if (declarations === undefined) {
        declarations = new Map(); state.modules.set(sourceModuleId, declarations)
        let members = moduleStates.get(sourceModuleId)
        if (!members) { members = new Set(); moduleStates.set(sourceModuleId, members) }
        members.add(state)
      }
      const token = Symbol(sourceModuleId)
      declarations.set(token, { config, dir: sourceModuleDir })
      invalidate(state, sourceModuleId)
      const owner = state
      return () => {
        const wasCurrent = [...declarations.keys()].at(-1) === token
        if (!declarations.delete(token)) return
        if (declarations.size === 0) {
          owner.modules.delete(sourceModuleId); owner.indexes.delete(sourceModuleId); owner.observations.delete(sourceModuleId)
          const members = moduleStates.get(sourceModuleId)
          members?.delete(owner)
          if (!members?.size) moduleStates.delete(sourceModuleId)
        }
        else if (wasCurrent) invalidate(owner, sourceModuleId)
        if (owner.modules.size === 0) { owner.dispose(); agents.delete(agent) }
      }
    },
  }
}
