import { Context, type Events } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock, ContentBlockType, ReasoningBlock, StreamChunk, TextBlock } from '@deepseek-ai/dsh-llm'
import { scopeChainOf, scopeOf, scopeTarget, type Scoped } from '@deepseek-ai/dsh-scope'
import { importHostCapability } from './host-package.ts'
import { historyEvents } from './history.ts'
import { createHash } from 'node:crypto'
import { pluginContracts } from './capabilities/options.ts'
import { capabilityAudience } from './agent-capability.ts'
import { pluginMessage } from './layers.ts'
import { actionFailure } from './actions/shared.ts'

export interface RecoveryObservation { state: string; observedAt: string }
type RecoveryRequest = Pick<Parameters<Events['agent/request']>[0], 'turn' | 'step' | 'signal'>
interface RecoveryCandidate extends RecoveryRequest {
  sessionId: string
  execution: string
  reason: string
}
interface RecoveryOptions {
  agent?: Agent
  recoveryState?: { claim(sessionId: string, execution: string, limit: number): { claimed: boolean; used: number } }
  onRecoveryCandidate?(candidate: RecoveryCandidate): void
}

export const name = 'generation-recovery'
export const inject = ['llm']
const observations = new WeakMap<object, RecoveryObservation>()
export const recoveryObservationOf = (agent: object) => observations.get(agent)

export const configContract = pluginContracts[name]
type RecoveryConfig = ReturnType<typeof configContract.parse>

function repeatDetector(threshold: number, maxCycle: number) {
  const tail: string[] = []
  tail.length = maxCycle
  const matches = new Float64Array(maxCycle + 1)
  let seen = 0
  return (text: string) => {
    let offset = 0
    for (const char of text) {
      offset += char.length
      let repeated = false
      for (let period = 1; period <= Math.min(seen, maxCycle); period++) {
        const needed = Math.max(threshold - period, 2 * period)
        const count = tail[(seen - period) % maxCycle] === char ? Math.min(matches[period]! + 1, needed) : 0
        matches[period] = count
        if (count >= needed) repeated = true
      }
      tail[seen % maxCycle] = char
      seen++
      if (repeated) return offset
    }
    return undefined
  }
}

function materialDetector(config: RecoveryConfig, previous: Set<string>[]) {
  if (!config.lineRepeatChars && !config.crossCallRepeatChars) return
  const counts = new Map<string, number>()
  let line = '', fenced = false, overflow = false, chars = 0, lines = 0, repeated = 0, dominant = 0
  const overlap = [0, 0]
  return {
    push(text: string) {
      let offset = 0
      for (const char of text) {
        if (lines >= 128) return
        offset += char.length
        if (char !== '\n') { if (line.length < 1024) line += char; else overflow = true; continue }
        const value = line.trim(); line = ''
        if (value.startsWith('```') || value.startsWith('~~~')) { fenced = !fenced; overflow = false; continue }
        if (overflow || fenced || value.startsWith('>') || value.length < 12) { overflow = false; continue }
        const key = createHash('sha256').update(value).digest('hex')
        const count = (counts.get(key) ?? 0) + 1
        counts.set(key, count); lines++; chars += value.length
        if (count > 1) repeated += value.length
        dominant = Math.max(dominant, count)
        previous.forEach((sample, index) => { if (sample.has(key)) overlap[index]! += value.length })
        if (config.lineRepeatChars > 0 && chars >= config.lineRepeatChars && lines >= 6 && repeated / chars >= 0.8 && dominant / lines >= 0.5) return { offset, cause: 'repeated-lines' }
        if (config.crossCallRepeatChars > 0 && chars >= config.crossCallRepeatChars && lines >= 6 && previous.length === 2 && overlap.every(value => value / chars >= 0.9)) return { offset, cause: 'repeated-material' }
      }
    },
    sample: () => lines >= 6 && chars >= config.crossCallRepeatChars ? new Set(counts.keys()) : undefined,
  }
}

export function apply(ctx: Context, raw: unknown, options: RecoveryOptions = {}) {
  const { agent } = options
  const config = configContract.parse(raw, name)
  if (!config.enabled || typeof agent?.session?.id !== 'string') return
  if (config.audience !== 'all' && config.audience !== capabilityAudience(agent)) return
  let active = true
  const lifetime = config.maintenanceCompression ? new AbortController() : undefined
  const samples: Record<'text' | 'reasoning', Set<string>[]> = { text: [], reasoning: [] }
  const clearSamples = () => { samples.text.length = 0; samples.reasoning.length = 0 }
  const observe = (state: string) => observations.set(agent, { state, observedAt: new Date().toISOString() })
  const report = (message: string) => { observe('reported'); ctx.logger?.warn?.(`${name}: ${message}`) }
  const limit = capabilityAudience(agent) === 'subagent' ? config.subagentRecoveryLimit : config.mainRecoveryLimit
  const coordinator = recoveryCoordinator(ctx, agent, config, { ...options, recover(candidate) {
    observe('candidate')
    if (!limit) return
    if (!options.recoveryState) { report('persistent recovery state unavailable; automatic recovery disabled'); return }
    try {
      const claimed = options.recoveryState.claim(agent.session.id, candidate.execution, limit)
      if (!claimed.claimed) { report(`recovery unavailable (${claimed.used}/${limit})`); return }
      observe('claimed')
      void (async () => {
        try {
          await agent.whenIdle()
          const valid = () => active && !candidate.signal?.aborted && coordinator.unchanged(candidate)
          if (!valid()) return
          if (lifetime) {
            const compaction = await recoveryCompactionOf(agent)
            if (!valid()) return
            if (!compaction) { report('official compaction unavailable; recovery stopped'); return }
            const signal = candidate.signal ? AbortSignal.any([candidate.signal, lifetime.signal]) : lifetime.signal
            if (await compaction.compactNow(agent, signal) === null) {
              if (valid()) report('maintenance no-op; recovery stopped')
              return
            }
          }
          if (!valid()) return
          const reason = candidate.reason === 'empty-final-step' ? '上一步没有可见输出。'
            : candidate.reason === 'silent-reasoning' ? '上一步推理过长，未输出正文。' : '上一步输出重复。'
          const text = reason + '请检查已完成的工作，避免重复操作，给出结果或说明阻塞原因。'
            + (lifetime ? '\n维护压缩已完成。' : '')
          agent.followup(pluginMessage('generation-recovery', text, '恢复异常生成'))
          observe('enqueued')
        } catch (error) { if (active && !candidate.signal?.aborted) report(actionFailure(error)) }
      })()
    } catch (error) { report(actionFailure(error)) }
  } }, () => active)
  const stop = ctx.effect(() => () => { active = false; lifetime?.abort(); clearSamples() })
  const off = ctx.on('llm/stream', (options, next) => {
    if (options.sessionId === agent.session.id && options.signal?.aborted) clearSamples()
    if (!active || options.signal?.aborted || options.purpose !== undefined || options.sessionId !== agent.session.id) return next()
    return (async function* (): AsyncGenerator<StreamChunk> {
      const detectors = {
        text: repeatDetector(config.textRepeatChars, config.maxCycleChars),
        reasoning: repeatDetector(config.reasoningRepeatChars, config.maxCycleChars),
      }
      const materials = { text: materialDetector(config, samples.text), reasoning: materialDetector(config, samples.reasoning) }
      const open = new Map<number, { type: ContentBlockType; text: string }>()
      const closed = new Set<number>()
      const finalized = new Set<number>()
      let hasToolCall = false
      let visibleText = false
      let reasoningChars = 0
      for await (const chunk of next()) {
        if ('index' in chunk && finalized.has(chunk.index)) continue
        if (!active || options.signal?.aborted) { clearSamples(); yield chunk; continue }
        if (chunk.type === 'tool-call-delta' || ('blockType' in chunk && chunk.blockType === 'tool-call')
          || ('block' in chunk && chunk.block?.type === 'tool-call')) hasToolCall = true
        if (chunk.type === 'block-start') open.set(chunk.index, { type: chunk.blockType, text: '' })
        if (chunk.type === 'block-end') { open.delete(chunk.index); closed.add(chunk.index) }
        if ((chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta') || closed.has(chunk.index)) { yield chunk; continue }
        const kind = chunk.type === 'text-delta' ? 'text' : 'reasoning'
        if (!open.has(chunk.index)) open.set(chunk.index, { type: kind, text: '' })
        const safe = !hasToolCall && [...open.values()].every(block => block.type === 'text' || block.type === 'reasoning')
        if (kind === 'text' && chunk.text.trim()) visibleText = true
        let cutoff = safe ? detectors[kind](chunk.text) : undefined
        let cause = 'repeated-' + kind
        const material = safe ? materials[kind]?.push(chunk.text) : undefined
        if (material && (cutoff === undefined || material.offset < cutoff)) { cutoff = material.offset; cause = material.cause }
        if (safe && kind === 'reasoning' && !visibleText && config.silentReasoningChars > 0) {
          const chars = [...chunk.text]
          const remaining = config.silentReasoningChars - reasoningChars
          reasoningChars += chars.length
          if (remaining > 0 && remaining <= chars.length) {
            const silentCutoff = chars.slice(0, remaining).join('').length
            if (cutoff === undefined || silentCutoff < cutoff) { cutoff = silentCutoff; cause = 'silent-reasoning' }
          }
        }
        const text = cutoff === undefined ? chunk.text : chunk.text.slice(0, cutoff)
        const block = open.get(chunk.index)
        if (block !== undefined) block.text += text
        yield cutoff === undefined ? chunk : { ...chunk, text }
        if (cutoff === undefined) continue
        if (!active || options.signal?.aborted) {
          const remainder = chunk.text.slice(cutoff)
          if (remainder) yield { ...chunk, text: remainder }
          continue
        }
        for (const [index, value] of open) {
          if (!active || options.signal?.aborted) break
          finalized.add(index)
          yield { type: 'block-end', index, block: value as TextBlock | ReasoningBlock }
        }
        if (!active || options.signal?.aborted) {
          const remainder = chunk.text.slice(cutoff)
          if (!finalized.has(chunk.index) && remainder) yield { ...chunk, text: remainder }
          continue
        }
        coordinator.mark(cause)
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      if (active && !options.signal?.aborted && !hasToolCall && config.crossCallRepeatChars > 0) {
        for (const kind of ['text', 'reasoning'] as const) {
          const sample = materials[kind]?.sample()
          if (sample) { samples[kind].push(sample); if (samples[kind].length > 2) samples[kind].shift() }
        }
      }
    })()
  })
  return () => { stop(); off(); coordinator.dispose(); observations.delete(agent) }
}

const visible = (content?: readonly ContentBlock[]) => Array.isArray(content) && content.some(block => block.type !== 'reasoning' && (block.type !== 'text' || block.text?.trim()))

export function recoveryCoordinator(ctx: Context, agent: Agent, config: Pick<RecoveryConfig, 'recoverEmpty'>,
  options: RecoveryOptions & { recover?(candidate: RecoveryCandidate): void }, isActive: () => boolean) {
  let frame: RecoveryRequest & { visible: boolean; interrupted?: boolean; reason?: string } | undefined
  let emitted: string | undefined
  const offRequest = ctx.on('agent/request', (payload, next) => {
    if (payload.agent !== agent) return next()
    frame = { turn: payload.turn, step: payload.step, signal: payload.signal, visible: false }
    return next()
  })
  const offEvent = ctx.on('session/event', (session, event) => {
    if (!isActive() || session.id !== agent.session.id || !frame) return
    if (event.type === 'assistant/message' && event.data?.turn === frame.turn) {
      const data = event.data
      if (data.step !== frame.step) return
      frame.visible = visible(data.message?.content)
      if (data.interrupted) frame.interrupted = true
    }
    if (event.type !== 'turn/end' || event.data?.turn !== frame.turn || frame.signal?.aborted || frame.interrupted) return
    const reason: string = event.data.reason?.kind
    if (reason !== 'completed' && reason !== 'no-visible-output') return
    const execution = `${frame.turn}:${frame.step}`
    if (execution === emitted || (!frame.reason && (!config.recoverEmpty || frame.visible))) return
    emitted = execution
    const candidate = { sessionId: session.id, execution, turn: frame.turn, step: frame.step, reason: frame.reason ?? 'empty-final-step', signal: frame.signal }
    options.onRecoveryCandidate?.(candidate)
    options.recover?.(candidate)
  })
  return {
    mark(reason: string) { if (frame && !frame.signal?.aborted) frame.reason = reason },
    dispose() { offRequest(); offEvent() },
    unchanged(candidate: RecoveryCandidate) {
      const latest = historyEvents(agent.session).findLast(event => event.type === 'turn/start')
      return !latest || latest.data?.turn === candidate.turn
    },
  }
}

export async function recoveryCompactionOf(agent: Agent): Promise<Context['compaction'] | undefined> {
  const official = await importHostCapability('@deepseek-ai/dsh-compaction-basic').catch(() => undefined)
  const ctx = agent.ctx
  if (!official) return ctx.get('compaction')
  const key = scopeOf(ctx)
  const target = scopeTarget(agent, key) as Scoped<Agent> & { [Context.filter](ctx: Context): boolean }
  const owners = [...ctx.registry.get(official.BasicCompactionEngine)?.fibers ?? []]
    .filter(fiber => fiber.uid !== null && fiber.state === 2 && target[Context.filter](fiber.ctx))
  for (const scope of [...scopeChainOf(key), undefined]) {
    const matches = owners.filter(fiber => scopeOf(fiber.ctx) === scope)
    if (matches.length > 0) return matches.length === 1 ? matches[0]!.ctx.get('compaction') : undefined
  }
  return ctx.get('compaction')
}
