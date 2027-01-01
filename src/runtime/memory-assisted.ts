import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import type Llm from '@deepseek-ai/dsh-llm'
import type { FinishReason, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { MemoryKnowledgeOwner } from '../host/memory-knowledge.ts'
import type { AssistedLimits } from '../host/memory-assisted-budget.ts'
import { readModuleVariableMembers } from '../host/module-slices.ts'
import { editModuleVariables } from '../host/module-variables.ts'
import { readModuleFacts } from '../host/module-params.ts'
import { revisionOf } from '../host/module-write.ts'
import { readLedgerIndex } from '../host/memory-ledger.ts'
import { identity as moduleIdentity } from '../host/memory-root.ts'
import { latestHumanInput } from '../host/memory-writing.ts'
import type { SessionActivityStatus } from '../shared/session-activities.ts'
import { MAX_ASSISTED_INPUT_TARGET } from '../shared/rules.ts'
import { auxiliaryPrompt, customDispatches, MEMORY_ORGANIZE_TASK, type CustomDispatch } from '../engine/auxiliary-dispatch.ts'
import { rootSession } from './memory-knowledge.ts'
import { tryRunMaintenance, waitForAgentIdle } from './agent-idle.ts'
import { createPushSessionActivityProducer } from './session-activities.ts'
import type { SessionActivityProducerItem } from './session-activities.ts'

declare module '@deepseek-ai/dsh-llm/types' { interface LlmRequestPurposeMap { [MEMORY_ORGANIZE_TASK]: true; 'module-auxiliary': true } }
const estimate = (text: string) => Math.max(1, Math.ceil(Buffer.byteLength(text, 'utf8') / 2))
const limitsOf = (directory: string, inputTarget?: number): AssistedLimits => {
  const config = readModuleFacts(directory).effectiveConfigs?.['memory-maintenance'] ?? {}
  const number = (key: string, fallback: number, max = fallback) => {
    const value = config[key] ?? fallback
    if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > max) throw new Error('辅助整理预算参数非法：' + key)
    return value as number
  }
  return {
    inputTarget: inputTarget ?? number('assistedInputTarget', 4096, MAX_ASSISTED_INPUT_TARGET), outputTokens: number('assistedOutputTokens', 1024),
    timeoutMs: number('assistedTimeoutMs', 20000),
  }
}
const usageTokens = (usage: TokenUsage | undefined): number | undefined => {
  if (!usage) return undefined
  const values = [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens ?? 0, usage.cacheWriteTokens ?? 0]
  if (values.some(value => !Number.isSafeInteger(value) || value < 0) || usage.totalTokens !== undefined && (!Number.isSafeInteger(usage.totalTokens) || usage.totalTokens < 0)) return undefined
  return Math.max(values.reduce((sum, value) => sum + value, 0), usage.totalTokens ?? 0)
}

function incompleteReason(finish: FinishReason | undefined): string {
  switch (finish?.kind) {
    case 'stop': return '辅助模型正常结束，但正文为空。'
    case 'max-tokens': return '辅助模型达到输出上限，任务未完成。'
    case 'tool-calls': return '辅助模型请求调用工具，任务未完成。'
    case 'aborted': return '辅助模型调用已取消。'
    case 'error':
      if (finish.failure.code === 'TIMEOUT') return '辅助模型调用超时。'
      if (finish.failure.code === 'EMPTY_RESPONSE') return '辅助模型返回空响应。'
      return '辅助模型返回错误，任务未完成。'
    case undefined: return '辅助模型未返回结束事件，中断原因未知。'
    default: return '辅助模型结束原因未知，任务未完成。'
  }
}

function organizationResult(candidate: string, refs: string[]) {
  const prefix = 'FORGET '
  const trimmed = candidate.trimStart()
  if (!trimmed.startsWith(prefix)) return { text: candidate, refs }
  const [header = '', ...body] = trimmed.slice(prefix.length).split('\n')
  const numbers = z.array(z.number().int().min(1).max(refs.length)).parse(JSON.parse(header))
  return { text: body.join('\n').trim(), refs, forget: new Set(numbers.map(n => refs[n - 1]!)) }
}

function reviewOrder(directory: string) {
  const index = readLedgerIndex(directory)
  const ids = [...index.origins.keys()].filter(index.current)
  // 把相同或相近的正文排在一起，取舍仍交给模型。
  ids.sort((a, b) => index.entry(a)!.text.localeCompare(index.entry(b)!.text))
  return new Set(ids)
}

interface AssistedJob {
  readonly task?: string
  readonly id: string
  readonly key: string
  readonly moduleId: string
  readonly rootSessionId: Agent['session']['id']
  readonly sessionId: Agent['session']['id']
  readonly controller: AbortController
  readonly time: number
  readonly observation: Record<string, unknown>
  showBlock(): boolean
  releaseBlock?: () => void
  description?: string
  tokens?: number
  durationMs?: number
  estimated?: boolean
}

const activityLabel = '记忆辅助整理'
const activityPhases: ReadonlyMap<unknown, readonly [SessionActivityStatus, string]> = new Map([
  ['preparing', ['running', '准备材料']],
  ['generating', ['running', '生成整理正文']],
  ['candidate', ['running', '提交整理候选']],
  ['published', ['done', '已发布']],
  ['cancelled', ['canceled', '已取消']],
  ['failed', ['failed', '整理失败']],
  ['unavailable', ['attention', '模型路由不可用']],
])

function activityItem(job: AssistedJob): SessionActivityProducerItem | undefined {
  const { state, error } = job.observation
  const phase = state === 'candidate' && error !== undefined
    ? activityPhases.get('failed')
    : activityPhases.get(state)
  if (!phase) return undefined
  const [status, phaseText] = phase
  const label = job.task ? '辅助任务 · ' + job.task : activityLabel
  const statusText = !job.task ? phaseText : state === 'generating' ? '正在生成' : state === 'failed' ? '任务失败' : phaseText
  return {
    id: job.id,
    state: state === 'candidate' && error !== undefined ? 'failed' : String(state),
    time: job.time,
    text: `${label} · ${job.moduleId}`,
    status,
    stoppable: status === 'running' && !job.controller.signal.aborted,
    navigate: { kind: 'workbench', moduleId: job.moduleId },
    details: {
      title: label,
      statusText,
      description: [...(job.description ? [job.description] : []), ...(job.estimated ? ['用量为预估值。'] : [])],
      usage: { tokens: job.tokens, durationMs: job.durationMs },
    },
  }
}

export function createMemoryAssisted(ctx: Context, knowledge: () => MemoryKnowledgeOwner | undefined, source: (id: string, agent: Agent) => string) {
  const modelSlot = AuxiliaryModel.bindSlot(ctx, {
    // 宿主用槽 ID 保存用户指定的提供方、模型和推理等级。
    id: 'module-auxiliary',
    label: { zh: '模块辅助模型', en: 'Module auxiliary model' },
    defaultModel: 'auxiliary',
    defaultEffort: 'inherit',
  })
  const running = new Map<string, AssistedJob>()
  const observations = new Map<string, AssistedJob>()
  const bySession = new Map<string, Set<AssistedJob>>()
  const cancelHooks = new Map<Agent, { aborts: Set<() => void>; release: () => void }>()
  let active = true
  const activities = createPushSessionActivityProducer({
    id: 'memory-assisted',
    label: activityLabel,
    stop(sessionId, id) {
      const job = [...(bySession.get(sessionId) ?? [])].find(job => job.id === id)
      if (!job || running.get(job.moduleId) !== job || !activityItem(job)?.stoppable) return false
      job.controller.abort(new Error('用户从会话面板停止'))
      return true
    },
  })
  const producer = {
    ...activities.producer,
    list(sessionId: string) {
      const items: SessionActivityProducerItem[] = []
      for (const job of bySession.get(sessionId) ?? []) {
        const item = activityItem(job)
        if (item && (item.status !== 'attention' || job.showBlock())) items.push(item)
        if (item?.status === 'failed' && job.showBlock()) {
          items.push({
            id: `backlog-${revisionOf(job.key)}`,
            status: 'attention', state: 'backlog',
            text: `${activityLabel} · ${job.moduleId}`,
            time: job.time,
            navigate: { kind: 'memory-organize', moduleId: job.moduleId },
            details: { title: activityLabel, statusText: '整理受阻', description: [job.description ?? '本次整理未能继续，原始记录已保留。'] },
          })
        }
      }
      return items
    },
  }
  const publish = (job: AssistedJob, previous?: AssistedJob) => {
    if (!active || observations.get(job.key) !== job) return
    if (previous && previous.sessionId !== job.sessionId) activities.notify(previous.sessionId)
    activities.notify(job.sessionId)
  }
  const remove = (job: AssistedJob) => {
    observations.delete(job.key)
    job.releaseBlock?.()
    const jobs = bySession.get(job.sessionId)
    jobs?.delete(job)
    if (jobs?.size === 0) bySession.delete(job.sessionId)
  }
  const attachCancel = (target: Agent, abort: () => void) => {
    let hook = cancelHooks.get(target)
    if (!hook) {
      const descriptor = Object.getOwnPropertyDescriptor(target, 'cancel'), original = target.cancel
      const aborts = new Set<() => void>()
      let mounted = true
      const wrapped: typeof original = function (this: Agent, cause, options) {
        try { return original.call(this, cause, options) }
        finally { if (active && mounted && this === target) for (const abort of aborts) abort() }
      }
      target.cancel = wrapped
      hook = { aborts, release: () => { mounted = false; if (target.cancel === wrapped) { if (descriptor) Object.defineProperty(target, 'cancel', descriptor); else Reflect.deleteProperty(target, 'cancel') }; cancelHooks.delete(target) } }
      cancelHooks.set(target, hook)
    }
    hook.aborts.add(abort)
    return () => { hook.aborts.delete(abort); if (!hook.aborts.size) hook.release() }
  }
  const start = (agent: Agent, job: AssistedJob, run: () => Promise<void>) => {
    const previous = observations.get(job.key)
    if (previous) remove(previous)
    observations.set(job.key, job)
    running.set(job.moduleId, job)
    let jobs = bySession.get(job.sessionId)
    if (!jobs) bySession.set(job.sessionId, jobs = new Set())
    jobs.add(job)
    const work = ctx.fiber.task<void>(async () => {
      const releases: Array<() => void> = []
      try {
        const root = ctx.get('agents')?.get(job.rootSessionId)
        for (const target of new Set([agent, root])) {
          if (target) releases.push(attachCancel(target, () => job.controller.abort(new Error('用户取消'))))
        }
        await Promise.resolve()
        await run()
      } finally {
        for (const release of releases) release()
        running.delete(job.moduleId)
        publish(job)
      }
    })
    publish(job, previous)
    return work
  }
  const prepare = async (agent: Agent, limits: AssistedLimits, signal: AbortSignal) => {
    const llm = ctx.get('llm')
    if (!llm) return { reason: '辅助模型服务不可用。' }
    try {
      const { route, configure } = await modelSlot.resolve(agent.model.current(), signal)
      const call = await llm.prepareCall({ ...route, maxTokens: limits.outputTokens }, signal, configure)
      if (call.config.maxTokens !== limits.outputTokens) return { reason: '当前路由不能约束辅助输出上限' }
      return { call }
    } catch {
      signal.throwIfAborted()
      return { reason: '无法按当前模型和推理等级准备辅助调用。' }
    }
  }
  const generate = async (call: Awaited<ReturnType<Llm['prepareCall']>>, job: AssistedJob, system: string, text: string,
    limits: AssistedLimits, signal: AbortSignal, timeout: () => void) => {
    const timer = setTimeout(timeout, limits.timeoutMs)
    timer.unref()
    try {
      let candidate = '', finish: FinishReason | undefined, usage: TokenUsage | undefined
      const purpose = job.task ? 'module-auxiliary' : MEMORY_ORGANIZE_TASK
      for await (const chunk of call.stream({ ...call.config, sessionId: job.sessionId, purpose, system,
        messages: [{ role: 'user', content: [{ type: 'text', text }] }], tools: [], signal })) {
        signal.throwIfAborted()
        if (chunk.type === 'usage') usage = chunk.usage
        if (chunk.type === 'block-end' && chunk.block.type === 'text') candidate += chunk.block.text
        if (chunk.type === 'finish') finish = chunk.reason
      }
      signal.throwIfAborted()
      const failure = finish?.kind !== 'stop' || !candidate.trim() ? incompleteReason(finish)
        : usage && usage.outputTokens > limits.outputTokens ? '模型实际输出超过请求上限，候选已拒绝。' : undefined
      return { candidate, tokens: usageTokens(usage), failure }
    } finally { clearTimeout(timer) }
  }
  const requestTask = async (id: string, agent: Agent, dispatch: CustomDispatch, boundary?: AbortSignal): Promise<void> => {
    const { task, inputVariable, outputVariable } = dispatch
    if (!active || running.has(id) || dispatch.signal.aborted || boundary?.aborted || ctx.fiber.signal.aborted) return
    const directory = source(id, agent)
    const snapshot = readModuleVariableMembers(directory)
    if (!snapshot.variablesEnabled || !Object.hasOwn(snapshot.variables, inputVariable)) return
    const text = snapshot.variables[inputVariable]
    if (!text?.trim()) return
    const prompt = auxiliaryPrompt(agent, id, task)
    const limits = limitsOf(directory, dispatch.inputTarget)
    const inputTokens = estimate(prompt.text + text)
    const identity = moduleIdentity(directory)
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, ctx.fiber.signal, prompt.signal, dispatch.signal, ...(boundary ? [boundary] : [])])
    const job: AssistedJob = {
      id: randomUUID(), key: JSON.stringify([directory, agent.session.id, task, 'variable']), task, moduleId: id,
      rootSessionId: rootSession(ctx, agent).id, sessionId: agent.session.id, controller,
      time: Date.now(), observation: { state: 'preparing' }, showBlock: () => false,
    }
    const valid = () => {
      signal.throwIfAborted()
      if (!active || source(id, agent) !== directory || moduleIdentity(directory) !== identity
        || !customDispatches(agent, id, dispatch.trigger).some(item => item.signal === dispatch.signal)
        || auxiliaryPrompt(agent, id, task).signal !== prompt.signal) throw new Error('辅助任务条件已变化')
    }
    await start(agent, job, async () => {
      const started = performance.now()
      let failure = '辅助任务条件已变化。', timedOut = false
      try {
        valid()
        if (inputTokens > limits.inputTarget) {
          job.description = '提示词与变量内容超过单批输入目标，未发送。'
          job.observation.state = 'failed'
          return
        }
        const { call, reason } = await prepare(agent, limits, signal)
        if (!call) { job.description = reason; job.observation.state = 'failed'; return }
        signal.throwIfAborted()
        job.observation.state = 'generating'
        publish(job)
        valid()
        const current = readModuleVariableMembers(directory).revisions
        const { variables: module, settings } = snapshot.revisions
        if (current.variables !== module || current.settings !== settings) {
          job.description = '模块变量或设置已变化，未发送。'
          job.observation.state = 'failed'
          return
        }
        failure = '辅助模型调用失败。'
        job.tokens = inputTokens + limits.outputTokens
        job.estimated = true
        const result = await generate(call, job, prompt.text, text, limits, signal, () => {
          timedOut = true
          controller.abort(new Error('辅助任务超时'))
        })
        if (result.tokens !== undefined) { job.tokens = result.tokens; job.estimated = false }
        if (result.failure) { job.description = result.failure; job.observation.state = 'failed'; return }
        failure = '辅助任务条件已变化或变量版本冲突，未能写回。'
        const saved = editModuleVariables(directory, {
          scope: 'module', changes: { [outputVariable]: result.candidate }, expectedRevisions: { module, settings },
        }, { checkSession: valid })
        job.observation.state = 'published'
        if (saved.publicationPending) job.description = '变量已保存，等待发布。'
      } catch {
        job.observation.state = signal.aborted && !timedOut ? 'cancelled' : 'failed'
        job.description = timedOut ? '辅助任务超时。' : signal.aborted ? '辅助任务已取消。' : failure
      } finally {
        job.durationMs = Math.ceil(performance.now() - started)
      }
    })
  }
  const identity = (id: string, agent: Agent) => {
    const directory = source(id, agent), owner = knowledge()
    if (!owner) throw new Error('共享记忆持久状态不可用')
    const access = owner.status(directory)
    if (access.state === 'unavailable') throw new Error('模块记忆状态不可用')
    const root = rootSession(ctx, agent)
    const key = JSON.stringify([directory, access.binding?.assistedIdentity ?? access.binding?.moduleIdentity ?? moduleIdentity(directory), root.id])
    return { directory, owner, access, root, key }
  }
  const status = (id: string, agent: Agent): Record<string, unknown> => {
    try {
      const { owner, key, root } = identity(id, agent)
      const job = observations.get(key)
      const observation = job?.sessionId === agent.session.id ? job.observation : undefined
      const budget = owner.assisted.read(key)
      const attempts = budget.attempts.map(row => (row.sessionId ?? root.id) === agent.session.id
        ? row : { tokens: row.tokens, elapsedMs: row.elapsedMs, estimated: row.estimated })
      const notified = job?.sessionId === agent.session.id && job.showBlock()
      const view: Record<string, unknown> = { state: 'idle', ...observation, budget: { ...budget, attempts, notified } }
      if (!notified) delete view.notice
      return view
    } catch { return { state: 'unavailable', reason: '辅助整理状态暂不可用。' } }
  }
  const request = async (id: string, agent: Agent, mode?: 'full' | { messageId: string; signal: AbortSignal; inputTarget?: number }): Promise<Record<string, unknown>> => {
    const dispatch = mode === 'full' ? undefined : mode
    const lifetime = ctx.fiber.signal
    lifetime.throwIfAborted()
    const initial = identity(id, agent), { directory, owner, root, key } = initial
    if (initial.access.continuity?.enabled === false) throw new Error(initial.access.continuity.guidance)
    const messageId = latestHumanInput(root)
    if (!active) throw new Error('辅助整理已释放')
    const busy = running.get(id)
    if (busy) return busy.key === key ? status(id, agent) : { state: 'deferred', reason: '该模块正在其他会话整理。' }
    if (dispatch && (dispatch.signal.aborted || messageId !== dispatch.messageId
      || owner.assisted.read(key).attempts.some(row => row.message === dispatch.messageId))) return status(id, agent)
    const prompt = auxiliaryPrompt(agent, id, MEMORY_ORGANIZE_TASK)
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, lifetime, prompt.signal, ...(dispatch ? [dispatch.signal] : [])])
    const full = mode === 'full' ? {
      remaining: reviewOrder(directory), previousPublications: initial.access.binding?.publications?.length ?? 0,
    } : undefined
    let previousSummary: string | undefined
    const observation: Record<string, unknown> = {
      state: 'preparing', estimated: true, ...(full && { full: true, processed: 0, remaining: full.remaining.size }),
    }
    const pendingIds = () => new Set(owner.records(directory).filter(row => row.pending).map(row => row.entryId))
    const job: AssistedJob = {
      id: randomUUID(), key, moduleId: id, rootSessionId: root.id,
      sessionId: agent.session.id,
      controller, time: Date.now(), observation,
      showBlock() {
        if (!observation.notice) return false
        try { return knowledge() === owner && !!owner.pendingCount(directory) }
        catch { return false }
      },
    }
    const activityStarted = performance.now()
    let previousId: string | undefined, expectedRevision = initial.access.consolidationRevision
    let processed = 0, previousCount = Infinity, totalTokens = 0, estimated = false
    let fault: string | undefined
    const abort = (reason: string) => controller.abort(new Error(reason))
    const measureActivity = () => { job.durationMs = Math.ceil(performance.now() - activityStarted) }
    const setState = (state: string) => {
      observation.state = state
      publish(job)
    }
    const block = (state: string, reason: string) => {
      job.releaseBlock?.()
      observation.reason = job.description = reason
      observation.notice = '辅助整理受阻：' + reason + ' 原始记录已保留。'
      if (job.showBlock()) {
        let pending = owner.pendingCount(directory)!
        job.releaseBlock = owner.onOverviewChange(() => {
          const count = owner.pendingCount(directory) ?? 0
          if (count >= pending) { pending = count; return }
          job.releaseBlock?.()
          delete job.releaseBlock
          delete observation.notice
          publish(job)
        })
      } else delete observation.notice
      measureActivity()
      setState(state)
    }
    const cancelled = () => {
      if (observation.state === 'published') return
      if (fault) { block('failed', fault); return }
      job.description = lifetime.aborted ? '模块已释放' : signal.reason instanceof Error ? signal.reason.message : '整理已取消。'
      observation.reason = job.description
      delete observation.notice
      measureActivity()
      setState('cancelled')
    }
    signal.addEventListener('abort', cancelled, { once: true })
    const runBatch = async () => {
      let failure = '整理材料准备失败。'
      const releases: Array<() => void> = []
      let reservation: string | undefined, started: number | undefined, elapsedMs: number | undefined
      let actual: number | undefined, committing = false, published = false
      const valid = () => {
        signal.throwIfAborted()
        if (!active || knowledge() !== owner || source(id, agent) !== directory) throw new Error('辅助整理所属模块已变化')
      }
      const verifyRevision = () => {
        valid()
        const next = identity(id, agent)
        if (next.key !== key || next.access.consolidationRevision !== expectedRevision) {
          abort('待整理记录已变化')
          signal.throwIfAborted()
        }
      }
      try {
        verifyRevision()
        const jobLimits = limitsOf(directory, dispatch?.inputTarget)
        const records = full?.remaining ?? pendingIds()
        const count = records.size
        if (!count) {
          setState(processed ? 'published' : 'no-work')
          return
        }
        if (count >= previousCount) { block('failed', '待整理记录没有减少，已停止续批。'); return }
        const entries = readLedgerIndex(directory)
        const selected: Array<{ number: number; ref: string; record: unknown }> = [], omitted: string[] = []
        const target = jobLimits.inputTarget * 2
        let bytes = Buffer.byteLength(prompt.text) + 2
        for (const entryId of records) {
          const entry = entries.entry(entryId)
          if (!entry) throw new Error('待整理账本条目已变化')
          const record = { ...entry }
          delete record.origin
          const fragment = { number: selected.length + 1, ref: entryId, record }
          const size = Buffer.byteLength(JSON.stringify(fragment)) + (selected.length ? 1 : 0)
          if (selected.length >= 200 || (selected.length && bytes + size > target)) {
            if (full) break
            omitted.push(entryId)
            continue
          }
          selected.push(fragment)
          bytes += size
          if (selected.length === 1 && previousSummary) {
            const extra = Buffer.byteLength(JSON.stringify({ previousSummary }))
            if (bytes + extra <= target) bytes += extra
            else previousSummary = undefined
          }
        }
        const text = JSON.stringify({ materials: selected, omitted: count - selected.length, ...(full && { full: true, previousSummary }) })
        const inputTokens = estimate(prompt.text + text)
        observation.inputTokens = inputTokens
        if (!full) observation.omitted = omitted
        job.tokens = totalTokens + inputTokens + jobLimits.outputTokens
        job.estimated = true
        const { call, reason } = await prepare(agent, jobLimits, signal)
        valid()
        if (!call) { block('unavailable', reason); return }
        failure = '无法预留辅助整理预算。'
        const reserved = await owner.assisted.reserve(key, messageId ?? job.id, inputTokens, jobLimits, agent.session.id, previousId)
        if (reserved.state !== 'reserved') {
          valid()
          observation.reason = reserved.reason
          setState(reserved.state)
          return
        }
        reservation = reserved.id
        valid()
        failure = '待整理记录已变化，未发送材料。'
        releases.push(owner.onChange(() => {
          if (!committing) try { verifyRevision() } catch { abort('待整理记录已变化') }
        }))
        if (full) {
          const current = readLedgerIndex(directory)
          if (selected.some(row => !current.current(row.ref))) throw new Error(failure)
        } else {
          const remaining = pendingIds()
          if (selected.some(row => !remaining.has(row.ref))) throw new Error(failure)
        }
        setState('generating')
        verifyRevision()
        failure = '辅助模型提示词规则已变化，未发送本批材料。'
        if (auxiliaryPrompt(agent, id, MEMORY_ORGANIZE_TASK).signal !== prompt.signal) { abort(failure); return }
        failure = '辅助模型调用未完成，原因未知。'
        started = performance.now()
        const generated = await generate(call, job, prompt.text, text, jobLimits, signal, () => {
          fault = '辅助整理达到单次时限'
          abort(fault)
        })
        elapsedMs = performance.now() - started
        actual = generated.tokens
        valid()
        totalTokens += actual ?? inputTokens + jobLimits.outputTokens
        estimated ||= actual === undefined
        job.tokens = totalTokens
        job.estimated = estimated
        measureActivity()
        if (generated.failure) { block('failed', generated.failure); return }
        failure = '整理结果的删除编号无效，本批未提交。'
        const resultData = organizationResult(generated.candidate, selected.map(row => row.ref))
        failure = '整理候选提交失败。'
        setState('candidate')
        valid()
        let publication
        do {
          await waitForAgentIdle(agent, signal)
          verifyRevision()
          publication = tryRunMaintenance(agent, activitySignal => {
            committing = true
            return owner.consolidate(directory, agent.session.id, { ...resultData, full, expectedRevision: expectedRevision! }, AbortSignal.any([signal, activitySignal]), valid)
          })
        } while (!publication)
        const result = await publication
        if (result.state !== 'published') {
          signal.throwIfAborted()
          Object.assign(observation, result)
          if (typeof result.processed === 'number') observation.processed = processed + result.processed
          if (result.state === 'candidate' && result.error !== undefined) {
            observation.error = '整理候选已保存，提交失败。'
            block('candidate', String(observation.error))
          } else block('failed', typeof result.reason === 'string' ? result.reason : '本批未能发布，已停止整理。')
          return
        }
        if (typeof result.processed !== 'number' || !Number.isSafeInteger(result.processed) || result.processed <= 0) {
          block('failed', '本批没有处理新记录，已停止整理。')
          return
        }
        published = true
        if (full) {
          for (const ref of resultData.refs) full.remaining.delete(ref)
          if (resultData.text) previousSummary = resultData.text
        }
        processed += result.processed
        observation.processed = processed
        if (result.remaining !== undefined) observation.remaining = result.remaining
        if (!mode || result.remaining === 0 || result.processed === count) {
          Object.assign(observation, result, { processed })
          if (!signal.aborted) setState('published')
          return
        }
        if (signal.aborted) return
        expectedRevision = typeof result.consolidationRevision === 'string' ? result.consolidationRevision : owner.status(directory).consolidationRevision
        previousCount = count
        setState('preparing')
      } catch {
        if (!signal.aborted) block('failed', failure)
        return
      } finally {
        for (const release of releases.reverse()) release()
        measureActivity()
        if (reservation) {
          const duration = elapsedMs ?? (started === undefined ? 0 : performance.now() - started)
          try {
            await owner.assisted.settle(key, reservation, published ? 'published' : String(observation.state), duration,
              actual, !published && typeof observation.reason === 'string' ? observation.reason : undefined)
          } catch {
            observation.settlementError = '辅助整理用量结算失败。'
            if (!signal.aborted) block('failed', '辅助整理用量结算失败。')
          }
        }
      }
      return observation.settlementError ? undefined : reservation
    }
    const work = start(agent, job, async () => {
      try {
        do {
          previousId = await runBatch()
        } while (previousId && !signal.aborted)
      } finally {
        signal.removeEventListener('abort', cancelled)
        measureActivity()
      }
    })
    void work.catch(() => {
      if (running.get(id) === job) running.delete(id)
      if (!signal.aborted) block('failed', '整理材料准备失败。')
    })
    return status(id, agent)
  }
  const waiting = new WeakMap<Agent['session'], AbortController>()
  const userInput = (session: Agent['session']) => {
    waiting.get(session)?.abort(new Error('新用户输入'))
    waiting.delete(session)
    for (const job of running.values()) if (job.rootSessionId === session.id) job.controller.abort(new Error('新用户输入'))
  }
  const offInbox = ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (message.source.kind === 'user') userInput(agent.session)
  }, { global: true })
  const offInput = ctx.on('session/event', (session, event) => {
    if (event.type === 'user/message' && event.data.source.kind === 'user') userInput(session)
  }, { global: true })
  const releaseSession = (sessionId: string, reason: string, moduleId?: string) => {
    for (const job of bySession.get(sessionId) ?? []) {
      if (moduleId !== undefined && job.moduleId !== moduleId) continue
      remove(job)
      job.controller.abort(new Error(reason))
      activities.notify(job.sessionId)
    }
  }
  const offDisposed = ctx.on('agent/disposed', ({ agent }) => releaseSession(agent.session.id, '会话已释放'), { global: true })
  return {
    request,
    requestTask,
    status,
    producer,
    untilNextInput(agent: Agent) {
      if (agent.inbox.nextStep.some(row => row.source.kind === 'user') || agent.inbox.nextTurn.some(row => row.source.kind === 'user')) return
      const boundary = new AbortController()
      waiting.set(agent.session, boundary)
      return boundary.signal
    },
    detached(id: string, agent: Agent) {
      releaseSession(agent.session.id, '来源模块已释放', id)
    },
    dispose() {
      active = false
      offInbox()
      offInput()
      offDisposed()
      const sessionIds = [...bySession.keys()]
      for (const job of observations.values()) remove(job)
      for (const sessionId of sessionIds) activities.notify(sessionId)
      activities.dispose()
      for (const job of running.values()) job.controller.abort(new Error('模块已释放'))
      for (const hook of cancelHooks.values()) hook.release()
    },
  }
}
