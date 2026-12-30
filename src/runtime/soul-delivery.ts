import { revisionOf as digest } from '../host/module-write.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SoulSelfParts } from '../host/soul-self.ts'
import { SOUL_CONTEXT_RESET, soulContributionTag } from '../host/soul-self.ts'

interface SoulDeliverySource {
  kind: string
  moduleId: string
  sessionId: string
  actionId: string
  soulDelivery: { version: 1; audience: string; form: 'baseline' | 'update'; digest: string; previous?: string; parts: Record<string, string>; textDigest: string }
}
export function deliverySource(value: unknown): SoulDeliverySource | undefined {
  if (!value || typeof value !== 'object') return
  const source = value as Record<string, unknown>, delivery = source.soulDelivery
  if (!delivery || typeof delivery !== 'object') return
  const stamp = delivery as Record<string, unknown>
  if (typeof source.kind === 'string' && source.kind.startsWith('plugin:') && source.kind === `plugin:${source.plugin}` && typeof source.moduleId === 'string'
    && typeof source.sessionId === 'string' && typeof source.actionId === 'string' && stamp.version === 1
    && (!('sessionId' in stamp) || stamp.sessionId === source.sessionId) && typeof stamp.audience === 'string'
    && (stamp.form === 'baseline' || stamp.form === 'update') && typeof stamp.digest === 'string' && /^[a-f0-9]{64}$/.test(stamp.digest)
    && typeof stamp.textDigest === 'string' && /^[a-f0-9]{64}$/.test(stamp.textDigest)
    && stamp.parts !== null && typeof stamp.parts === 'object' && !Array.isArray(stamp.parts)
    && Object.values(stamp.parts).every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))
    && (stamp.form === 'baseline' || typeof stamp.previous === 'string')) return value as SoulDeliverySource
}
export function messageText(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return
  const content = (value as { content?: unknown }).content
  if (!Array.isArray(content) || content.some(part => !part || part.type !== 'text' || typeof part.text !== 'string')) return
  return content.map(part => part.text).join('')
}

const summarize = (mapping: Record<string, string>) => digest(JSON.stringify(Object.entries(mapping).sort(([a], [b]) => a.localeCompare(b))))

type Session = Agent['session']
type Delivery = SoulDeliverySource['soulDelivery']

export function createSoulDelivery() {
  const cursors = new WeakMap<Session, { generation: number; end: Session['seq']; nodes: number; chains: Map<string, Delivery> }>()
  return async function accepted(session: Session, id: string, audience: string, signal?: AbortSignal): Promise<Delivery | undefined> {
    const { surface, seq: end } = session
    const generation = surface.contentGeneration
    const prior = cursors.get(session)
    const cursor = prior?.generation === generation ? prior : undefined
    const key = JSON.stringify([id, audience])
    if (cursor?.end === end) return cursor.chains.get(key)
    const start = cursor?.end ?? session.inheritedEventCount
    const events = await session.readEvents(start, end)
    signal?.throwIfAborted()
    if (session.seq !== end) return accepted(session, id, audience, signal)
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
        || source.actionId !== raw.actionId || source.soulDelivery.audience !== raw.soulDelivery.audience) continue
      const stamp = source.soulDelivery, chain = JSON.stringify([source.moduleId, stamp.audience])
      const body = messageText(message)
      if (body === undefined || digest(body) !== stamp.textDigest || summarize(stamp.parts) !== stamp.digest
        || (stamp.form === 'update' && chains.get(chain)?.digest !== stamp.previous)) chains.delete(chain)
      else chains.set(chain, stamp)
    }
    cursors.set(session, { generation, end, nodes: nodes.length, chains })
    return chains.get(key)
  }
}

export function proposeSoulDelivery(parts: SoulSelfParts, previous: Delivery | undefined, audience: string, budget: number) {
  const entries = [['identity', parts.identity], ...parts.learning.map(row => [row.id, row.text]), ...parts.facts.map(row => [row.id, row.text])] as Array<[string, string]>
  const current = Object.fromEntries(entries.map(([key, text]) => [key, digest(text)]))
  const summary = summarize(current)
  if (previous?.digest === summary) return null
  let form: 'baseline' | 'update' = previous ? 'update' : 'baseline'
  if (previous && ('omission:budget' in previous.parts || 'omission:budget' in current)) form = 'baseline'
  const changes = entries.filter(([key]) => previous?.parts[key] !== current[key]).map(([, text]) => text)
  for (const key of Object.keys(previous?.parts ?? {})) {
    if (key !== 'pressure:warning' && !(key in current)) changes.push(`[贡献 ${soulContributionTag(key)}] 已失效，不再依据。`)
  }
  if (!changes.length) return null
  let text = form === 'baseline' ? [SOUL_CONTEXT_RESET, ...entries.map(([, text]) => text)].filter(Boolean).join('\n') : changes.join('\n')
  if (Buffer.byteLength(text) > budget) {
    form = 'baseline'
    text = [SOUL_CONTEXT_RESET, ...entries.map(([, text]) => text)].filter(Boolean).join('\n')
  }
  return { text, source: { soulDelivery: { version: 1 as const, audience, form, digest: summary, parts: current, textDigest: digest(text), ...(form === 'update' ? { previous: previous!.digest } : {}) } } }
}
