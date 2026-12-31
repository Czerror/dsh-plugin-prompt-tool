import { randomUUID } from 'node:crypto'
import { watch } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import type Llm from '@deepseek-ai/dsh-llm'
import type { FinishReason, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { SoulKnowledgeOwner } from '../host/soul-knowledge.ts'
import type { AssistedLimits } from '../host/soul-assisted-budget.ts'
import { readModuleFacts } from '../host/module-params.ts'
import { revisionOf } from '../host/module-write.ts'
import { readSoulLedgerProjection } from '../host/soul-ledger.ts'
import { memoryRoot } from '../host/soul-root.ts'
import { latestHumanInput } from '../host/soul-writing.ts'
import type { RetrievalEvent } from '../engine/retrieval-reference.ts'
import type { SessionActivityStatus } from '../shared/session-activities.ts'
import { MAX_ASSISTED_INPUT_TARGET } from '../shared/rules.ts'
import { auxiliaryPrompt, SOUL_ORGANIZE_TASK } from '../engine/auxiliary-dispatch.ts'
import { soulPermissions } from '../engine/soul-permissions.ts'
import { captureSoulPermissions, soulRoot } from './soul-knowledge.ts'
import { waitForAgentIdle } from './agent-idle.ts'
import { createPushSessionActivityProducer } from './session-activities.ts'
import type { SessionActivityProducerItem } from './session-activities.ts'

declare module '@deepseek-ai/dsh-llm/types' { interface LlmRequestPurposeMap { [SOUL_ORGANIZE_TASK]: true } }
const estimate = (text: string) => Math.max(1, Math.ceil(Buffer.byteLength(text, 'utf8') / 2))
const limitsOf = (directory: string, inputTarget?: number): AssistedLimits => {
  const config = readModuleFacts(directory).effectiveConfigs?.['soul-maintenance'] ?? {}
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
    case 'max-tokens': return '辅助模型达到输出上限，整理未完成。'
    case 'tool-calls': return '辅助模型请求调用工具，整理未完成。'
    case 'aborted': return '辅助模型调用已取消。'
    case 'error':
      if (finish.failure.code === 'TIMEOUT') return '辅助模型调用超时。'
      if (finish.failure.code === 'EMPTY_RESPONSE') return '辅助模型返回空响应。'
      return '辅助模型返回错误，整理未完成。'
    case undefined: return '辅助模型未返回结束事件，中断原因未知。'
    default: return '辅助模型结束原因未知，整理未完成。'
  }
}

interface AssistedJob {
  readonly id: string
  readonly key: string
  readonly moduleId: string
  readonly rootSessionId: string
  readonly sessionId: string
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

const activityLabel = 'Soul 辅助整理'
const activityPhases: ReadonlyMap<unknown, readonly [SessionActivityStatus, string]> = new Map([
  ['preparing', ['running', '准备材料']],
  ['generating', ['running', '生成整理正文']],
  ['candidate', ['running', '提交整理候选']],
  ['published', ['done', '已发布']],
  ['cancelled', ['canceled', '已取消']],
  ['failed', ['failed', '整理失败']],
  ['unavailable', ['attention', '模型路由不可用']],
  ['missing-evidence', ['attention', '待整理记录的原始证据不可用']],
])

function activityItem(job: AssistedJob): SessionActivityProducerItem | undefined {
  const { state, error } = job.observation
  const phase = state === 'candidate' && error !== undefined
    ? activityPhases.get('failed')
    : activityPhases.get(state)
  if (!phase) return undefined
  const [status, statusText] = phase
  return {
    id: job.id,
    state: state === 'candidate' && error !== undefined ? 'failed' : String(state),
    time: job.time,
    text: `${activityLabel} · ${job.moduleId}`,
    status,
    stoppable: status === 'running' && !job.controller.signal.aborted,
    navigate: { kind: 'workbench', moduleId: job.moduleId },
    details: {
      title: activityLabel,
      statusText,
      description: [...(job.description ? [job.description] : []), ...(job.estimated ? ['用量为预估值。'] : [])],
      usage: { tokens: job.tokens, durationMs: job.durationMs },
    },
  }
}

export function createSoulAssisted(ctx: Context, knowledge: () => SoulKnowledgeOwner | undefined, source: (id: string, agent: Agent) => string, admit: (id: string, agent: Agent) => Promise<void>) {
  const modelSlot = AuxiliaryModel.bindSlot(ctx, {
    id: SOUL_ORGANIZE_TASK,
    label: { zh: activityLabel, en: 'Soul assisted consolidation' },
    defaultModel: 'auxiliary',
    defaultEffort: 'inherit',
  })
  const running = new Map<string, AssistedJob>()
  const observations = new Map<string, AssistedJob>()
  const bySession = new Map<string, Set<AssistedJob>>()
  const cancelHooks = new Map<Agent, { aborts: Set<() => void>; release: () => void }>()
  let active = true
  const activities = createPushSessionActivityProducer({
    id: 'soul-assisted',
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
            navigate: { kind: 'soul-organize', moduleId: job.moduleId },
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
  const identity = (id: string, agent: Agent) => {
    const directory = source(id, agent), owner = knowledge()
    if (!owner) throw new Error('共享记忆持久状态不可用')
    const access = owner.status(directory, agent.session.id)
    if (!access.continuity?.enabled || !access.binding) throw new Error(access.continuity?.guidance ?? '记忆授权状态不可用')
    const participant = owner.participant(directory, agent.session.id) ?? { rootSessionId: soulRoot(ctx, agent).id, rootMessageId: undefined }
    const key = JSON.stringify([directory, access.binding.assistedIdentity ?? access.binding.moduleIdentity, participant.rootSessionId])
    return { directory, owner, access, participant, key }
  }
  const status = (id: string, agent: Agent): Record<string, unknown> => {
    try {
      const { owner, key, participant } = identity(id, agent)
      const job = observations.get(key)
      const observation = job?.sessionId === agent.session.id ? job.observation : undefined
      if (!soulPermissions(agent, id).overview) return { state: observation?.state ?? 'idle' }
      const budget = owner.assisted.read(key)
      const attempts = budget.attempts.map(row => (row.sessionId ?? participant.rootSessionId) === agent.session.id
        ? row : { tokens: row.tokens, elapsedMs: row.elapsedMs, estimated: row.estimated })
      const notified = job?.sessionId === agent.session.id && job.showBlock()
      const view: Record<string, unknown> = { state: 'idle', ...observation, budget: { ...budget, attempts, notified } }
      if (!notified) delete view.notice
      return view
    } catch { return { state: 'unavailable', reason: '辅助整理状态暂不可用。' } }
  }
  const request = async (id: string, agent: Agent, dispatch?: { messageId: string; signal: AbortSignal; inputTarget?: number }): Promise<Record<string, unknown>> => {
    const { permissions, verify } = captureSoulPermissions(agent, id)
    if (!permissions.assist) throw new Error('未获准辅助整理')
    ctx.fiber.signal.throwIfAborted()
    await admit(id, agent)
    const lifetime = ctx.fiber.signal
    lifetime.throwIfAborted()
    verify()
    const initial = identity(id, agent), { directory, owner, participant, key } = initial
    if (!participant.rootMessageId) throw new Error('辅助整理缺少真实根用户回合')
    if (!active) throw new Error('辅助整理已释放')
    const busy = running.get(id)
    if (busy) return busy.key === key ? status(id, agent) : { state: 'deferred', reason: '该模块正在其他会话整理。' }
    if (dispatch && (dispatch.signal.aborted || participant.rootMessageId !== dispatch.messageId
      || owner.assisted.read(key).attempts.some(row => row.message === dispatch.messageId))) return status(id, agent)
    const prompt = auxiliaryPrompt(agent, id, SOUL_ORGANIZE_TASK)
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, lifetime, prompt.signal, ...(dispatch ? [dispatch.signal] : [])])
    const observation: Record<string, unknown> = { state: 'preparing', estimated: true }
    const job: AssistedJob = {
      id: randomUUID(), key, moduleId: id, rootSessionId: participant.rootSessionId,
      sessionId: agent.session.id,
      controller, time: Date.now(), observation,
      showBlock() {
        if (!observation.notice) return false
        try { return knowledge() === owner && soulPermissions(agent, id).overview && owner.continuityEnabled(directory) && !!owner.pendingCount(directory) }
        catch { return false }
      },
    }
    const previous = observations.get(key), activityStarted = performance.now()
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
          if (owner.continuityEnabled(directory) && count >= pending) { pending = count; return }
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
    if (previous) remove(previous)
    observations.set(key, job)
    running.set(id, job)
    let jobs = bySession.get(job.sessionId)
    if (!jobs) bySession.set(job.sessionId, jobs = new Set())
    jobs.add(job)
    const runBatch = async () => {
      let failure = '整理材料准备失败。'
      const releases: Array<() => void> = []
      let reservation: string | undefined, started: number | undefined, elapsedMs: number | undefined
      let usage: TokenUsage | undefined, streamed = false, committing = false, published = false
      let selectedSources: string[] = []
      const assertControl = owner.control(directory, agent.session.id, permissions)
      const valid = () => {
        signal.throwIfAborted()
        if (!active || knowledge() !== owner || source(id, agent) !== directory) throw new Error('辅助整理所属模块已变化')
        verify()
        assertControl(selectedSources)
      }
      const readRoot = async () => {
        valid()
        const root = await owner.readEvidence(participant.rootSessionId, signal)
        valid()
        if (latestHumanInput(root) !== participant.rootMessageId) { abort('新用户输入'); signal.throwIfAborted() }
        return root
      }
      try {
        valid()
        if (previousId) {
          const next = identity(id, agent)
          if (next.owner !== owner || next.key !== key || next.participant.rootMessageId !== participant.rootMessageId
            || next.access.consolidationRevision !== expectedRevision) { abort('来源或授权变化'); return }
        }
        const jobLimits = limitsOf(directory, dispatch?.inputTarget)
        const scope = { directory, sessionId: agent.session.id, permissions }
        const records = await owner.withMemory([scope], signal, () => {
          valid()
          return owner.records(directory, scope.sessionId).filter(row => row.pending)
        })
        valid()
        if (!records.length) {
          setState(processed ? 'published' : 'no-work')
          return
        }
        if (records.length >= previousCount) { block('failed', '待整理记录没有减少，已停止续批。'); return }
        const selected: Array<{ ref: string; source: string; record: unknown; material: unknown }> = [], omitted: string[] = []
        const entries = new Map(readSoulLedgerProjection(directory).entries.map(entry => [entry.id, entry]))
        const selectedSessions = new Set([participant.rootSessionId])
        const availableSources = () => new Set(owner.histories(directory, scope.sessionId).map(row => row.id))
        const pending = { ...scope, candidates: true, recordRefs: records.map(row => row.entryId),
          sessionIds: [...new Set([participant.rootSessionId, ...records.map(row => row.sessionId)])] }
        await owner.withEvidence([pending], signal, async () => {
          const rootSession = await readRoot()
          const available = availableSources()
          let lastSession: string | undefined
          let events = new Map<number, RetrievalEvent>()
          for (const row of records) {
            if (!available.has(row.sourceId)) { omitted.push(row.entryId); continue }
            if (lastSession !== row.sessionId) {
              const session = row.sessionId === participant.rootSessionId ? rootSession : await owner.readEvidence(row.sessionId, signal)
              valid()
              events = new Map(session?.snapshotEvents().map(event => [event.seq, event]))
              lastSession = row.sessionId
            }
            const event = events.get(row.seq)
            if (!event || revisionOf(JSON.stringify(event)) !== row.version) throw new Error('待整理来源已变化')
            const entry = entries.get(row.entryId)
            if (!entry || (entry.origin as { operation?: string } | undefined)?.operation !== row.operation) throw new Error('待整理账本条目已变化')
            const fragment = { ref: row.entryId, source: row.sourceId, record: entry, material: event }
            if (selected.length && estimate(prompt.text + JSON.stringify([...selected, fragment])) > jobLimits.inputTarget) omitted.push(row.entryId)
            else { selected.push(fragment); selectedSessions.add(row.sessionId) }
          }
        })
        selectedSources = [...new Set(selected.map(row => row.source))]
        valid()
        if (!selected.length) {
          block('missing-evidence', '待整理记录的原始证据暂不可用，正式记录仍可查阅。')
          return
        }
        const text = JSON.stringify({ materials: selected, omitted: omitted.length }), inputTokens = estimate(prompt.text + text)
        observation.inputTokens = inputTokens; observation.omitted = omitted
        job.tokens = totalTokens + inputTokens + jobLimits.outputTokens
        job.estimated = true
        const llm = ctx.get('llm')
        const routeUnavailable = (reason: string) => block('unavailable', reason)
        if (!llm) { routeUnavailable('辅助模型服务不可用。'); return }
        let call: Awaited<ReturnType<Llm['prepareCall']>>
        try {
          const { route, configure } = await modelSlot.resolve(agent.model.current(), signal)
          call = await llm.prepareCall({ ...route, maxTokens: jobLimits.outputTokens }, signal, configure)
        } catch {
          valid()
          routeUnavailable('无法按当前模型和推理等级准备辅助整理调用。')
          return
        }
        valid()
        if (call.config.maxTokens !== jobLimits.outputTokens) { routeUnavailable('当前路由不能约束辅助输出上限'); return }
        failure = '无法预留辅助整理预算。'
        const reserved = await owner.assisted.reserve(key, participant.rootMessageId!, inputTokens, jobLimits, agent.session.id, previousId)
        if (reserved.state !== 'reserved') {
          valid()
          observation.reason = reserved.reason
          setState(reserved.state)
          return
        }
        reservation = reserved.id
        valid()
        failure = '无法监视整理材料及其授权。'
        const checkChange = () => { if (!committing) try { valid() } catch { abort('来源或授权变化') } }
        releases.push(owner.onChange(checkChange))
        const watcher = watch(memoryRoot(directory), checkChange)
        watcher.on('error', () => { fault = '知识来源监视不可用'; abort(fault) })
        releases.push(() => watcher.close())
        failure = '待整理来源或授权已变化，未发送材料。'
        await owner.withEvidence([{ ...scope, recordRefs: selected.map(row => row.ref), sessionIds: [...selectedSessions] }], signal, async () => {
          await readRoot()
          const available = availableSources()
          const remaining = new Set(owner.records(directory, scope.sessionId).filter(row => row.pending).map(row => row.entryId))
          if (selected.some(row => !available.has(row.source) || !remaining.has(row.ref))) throw new Error(failure)
        })
        valid()
        setState('generating')
        valid()
        failure = '辅助模型提示词规则已变化，未发送本批材料。'
        if (auxiliaryPrompt(agent, id, SOUL_ORGANIZE_TASK).signal !== prompt.signal) { abort(failure); return }
        const timer = setTimeout(() => { fault = '辅助整理达到单次时限'; abort(fault) }, jobLimits.timeoutMs)
        timer.unref(); releases.push(() => clearTimeout(timer))
        failure = '辅助模型调用未完成，原因未知。'
        started = performance.now()
        let candidate = '', finish: FinishReason | undefined
        for await (const chunk of call.stream({ ...call.config, sessionId: agent.session.id, purpose: SOUL_ORGANIZE_TASK, system: prompt.text, messages: [{ role: 'user', content: [{ type: 'text', text }] }], tools: [], signal })) {
          signal.throwIfAborted()
          if (chunk.type === 'usage') usage = chunk.usage
          if (chunk.type === 'block-end' && chunk.block.type === 'text') candidate += chunk.block.text
          if (chunk.type === 'finish') finish = chunk.reason
        }
        elapsedMs = performance.now() - started
        clearTimeout(timer)
        streamed = true
        valid()
        const actual = usageTokens(usage)
        totalTokens += actual ?? inputTokens + jobLimits.outputTokens
        estimated ||= actual === undefined
        job.tokens = totalTokens
        job.estimated = estimated
        measureActivity()
        if (finish?.kind !== 'stop' || !candidate.trim()) {
          failure = incompleteReason(finish)
          throw new Error(failure)
        }
        if (usage && usage.outputTokens > jobLimits.outputTokens) {
          failure = '模型实际输出超过请求上限，候选已拒绝。'
          throw new Error(failure)
        }
        failure = '整理候选提交失败。'
        setState('candidate')
        valid()
        await waitForAgentIdle(agent, signal)
        valid()
        const result = await agent.runMaintenance(activitySignal => {
          valid()
          committing = true
          return owner.consolidate(directory, agent.session.id, { text: candidate, refs: selected.map(row => row.ref), expectedRevision: expectedRevision! }, AbortSignal.any([signal, activitySignal]), valid, permissions)
        })
        if (result.state !== 'published') {
          signal.throwIfAborted()
          Object.assign(observation, result)
          if (result.state === 'candidate' && result.error !== undefined) {
            observation.error = '整理候选已保存，提交失败。'
            block('candidate', String(observation.error))
          } else block('failed', '本批未能发布，已停止整理。')
          return
        }
        if (typeof result.processed !== 'number' || !Number.isSafeInteger(result.processed) || result.processed <= 0) {
          block('failed', '本批没有处理新记录，已停止整理。')
          return
        }
        published = true
        processed += result.processed
        observation.processed = processed
        if (result.remaining !== undefined) observation.remaining = result.remaining
        if (!dispatch || result.remaining === 0 || result.processed === records.length) {
          Object.assign(observation, result, { processed })
          if (!signal.aborted) setState('published')
          return
        }
        if (signal.aborted) return
        expectedRevision = typeof result.consolidationRevision === 'string' ? result.consolidationRevision : owner.status(directory).consolidationRevision
        previousCount = records.length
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
              streamed ? usageTokens(usage) : undefined, !published && typeof observation.reason === 'string' ? observation.reason : undefined)
          } catch {
            observation.settlementError = '辅助整理用量结算失败。'
            if (!signal.aborted) block('failed', '辅助整理用量结算失败。')
          }
        }
      }
      return observation.settlementError ? undefined : reservation
    }
    const work = ctx.fiber.task<void>(async () => {
      await Promise.resolve()
      const releaseCancel: Array<() => void> = []
      try {
        const agents = ctx.get('agents') as { get(id: string): Agent | undefined } | undefined
        for (const target of new Set([agent, agents?.get(participant.rootSessionId)].filter((value): value is Agent => !!value))) {
          releaseCancel.push(attachCancel(target, () => abort('用户取消')))
        }
        do {
          previousId = await runBatch()
        } while (previousId && !signal.aborted)
      } finally {
        signal.removeEventListener('abort', cancelled)
        for (const release of releaseCancel) release()
        running.delete(id)
        measureActivity()
        publish(job)
      }
    })
    void work.catch(() => {
      if (running.get(id) === job) running.delete(id)
      if (!signal.aborted) block('failed', '整理材料准备失败。')
    })
    publish(job, previous)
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
