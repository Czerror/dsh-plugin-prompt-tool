import { revisionOf as digest } from '../host/module-write.ts'
import { pluginIdentityOf } from '../engine/delivery.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MemoryContextParts } from '../host/memory-context.ts'
import { renderMemoryContext, memoryContributionTag } from '../host/memory-context.ts'

interface MemoryDeliverySource {
  kind: string
  moduleId: string
  sessionId: string
  ruleId: string
  actionId: string
  memoryDelivery: { version: 1; audience: string; form: 'baseline' | 'update'; digest: string; previous?: string; parts: Record<string, string>; textDigest: string }
}
export function deliverySource(value: unknown): MemoryDeliverySource | undefined {
  if (!value || typeof value !== 'object') return
  const source = value as Record<string, unknown>, delivery = source.memoryDelivery
  if (!delivery || typeof delivery !== 'object') return
  const stamp = delivery as Record<string, unknown>
  if (typeof source.kind === 'string' && source.kind === `plugin:${pluginIdentityOf(source)}` && typeof source.moduleId === 'string'
    && typeof source.ruleId === 'string'
    && typeof source.sessionId === 'string' && typeof source.actionId === 'string' && stamp.version === 1
    && typeof stamp.audience === 'string'
    && (stamp.form === 'baseline' || stamp.form === 'update') && typeof stamp.digest === 'string' && /^[a-f0-9]{64}$/.test(stamp.digest)
    && typeof stamp.textDigest === 'string' && /^[a-f0-9]{64}$/.test(stamp.textDigest)
    && stamp.parts !== null && typeof stamp.parts === 'object' && !Array.isArray(stamp.parts)
    && Object.values(stamp.parts).every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))
    && (stamp.form === 'baseline' || typeof stamp.previous === 'string')) return {
      kind: source.kind, moduleId: source.moduleId, sessionId: source.sessionId, ruleId: source.ruleId, actionId: source.actionId,
      memoryDelivery: stamp as Delivery,
    }
}
export function messageText(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return
  const content = (value as { content?: unknown }).content
  if (!Array.isArray(content) || content.some(part => !part || part.type !== 'text' || typeof part.text !== 'string')) return
  return content.map(part => part.text).join('')
}

const summarize = (mapping: Record<string, string>) => digest(JSON.stringify(Object.entries(mapping).sort(([a], [b]) => a.localeCompare(b))))

type Session = Agent['session']
type Delivery = MemoryDeliverySource['memoryDelivery']

interface Action { ruleId?: string; actionId?: string }
const chainKey = (id: string, audience: string, { ruleId, actionId }: Action) => JSON.stringify([id, audience, ruleId, actionId])

export function createMemoryDelivery() {
  const cursors = new WeakMap<Session, { generation: number; end: Session['seq']; nodes: number; chains: Map<string, Delivery> }>()
  return async function accepted(session: Session, id: string, audience: string, signal?: AbortSignal, action: Action = {}): Promise<Delivery | undefined> {
    const { surface, seq: end } = session
    const generation = surface.contentGeneration
    const prior = cursors.get(session)
    const cursor = prior?.generation === generation ? prior : undefined
    const key = chainKey(id, audience, action)
    if (cursor?.end === end) return cursor.chains.get(key)
    const start = cursor?.end ?? session.inheritedEventCount
    const events = await session.readEvents(start, end)
    signal?.throwIfAborted()
    if (session.seq !== end) return accepted(session, id, audience, signal, action)
    const nodes = surface.nodes
    const chains = new Map(cursor?.chains)
    for (let i = cursor?.nodes ?? 0; i < nodes.length; i++) {
      const seq = nodes[i]!
      if (!session.isOwnSeq(seq)) continue
      const event = events[seq - start]
      if (event?.type !== 'user/message') continue
      const raw = deliverySource(event.data.source)
      if (!raw || raw.sessionId !== session.id) continue
      const message = session.deriveEventMessage(event)
      const source = deliverySource(message?.source)
      if (!source || source.sessionId !== session.id || source.kind !== raw.kind || source.moduleId !== raw.moduleId
        || source.ruleId !== raw.ruleId || source.actionId !== raw.actionId || source.memoryDelivery.audience !== raw.memoryDelivery.audience) continue
      const stamp = source.memoryDelivery, chain = chainKey(source.moduleId, stamp.audience, source)
      const body = messageText(message)
      if (body === undefined || digest(body) !== stamp.textDigest || summarize(stamp.parts) !== stamp.digest
        || (stamp.form === 'update' && chains.get(chain)?.digest !== stamp.previous)) chains.delete(chain)
      else chains.set(chain, stamp)
    }
    cursors.set(session, { generation, end, nodes: nodes.length, chains })
    return chains.get(key)
  }
}

export function proposeMemoryDelivery(parts: MemoryContextParts, previous: Delivery | undefined, audience: string, budget: number) {
  const entries = [{ id: 'context', text: parts.heading }, ...parts.learning]
  const current = Object.fromEntries(entries.map(({ id, text }) => [id, digest(text)]))
  const summary = summarize(current)
  if (previous?.digest === summary) return null
  const changes = entries.filter(({ id }) => previous?.parts[id] !== current[id]).map(row => row.text)
  const removed = Object.keys(previous?.parts ?? {}).filter(id => !Object.hasOwn(current, id))
  if (!changes.length && !removed.length) return null
  const omitted = 'omission:budget' in current
  const expired = omitted ? [] : removed.filter(id => id !== 'omission:budget').map(id => `[贡献 ${memoryContributionTag(id)}] 已失效。`)
  const delta = previous ? [...changes, ...expired].join('\n') : ''
  const update = previous && !('omission:budget' in previous.parts) && !omitted && Buffer.byteLength(delta) <= budget
  let text = delta
  if (!update) {
    const snapshot = renderMemoryContext(parts)
    text = [snapshot, ...expired].join('\n')
    if (Buffer.byteLength(text) > budget) text = snapshot
  }
  const chain = update ? { form: 'update' as const, previous: previous.digest } : { form: 'baseline' as const }
  return { text, source: { memoryDelivery: { version: 1 as const, audience, ...chain, digest: summary, parts: current, textDigest: digest(text) } } }
}
