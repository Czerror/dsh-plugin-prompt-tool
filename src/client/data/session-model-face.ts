import type { SessionModelFace, SessionModelSnapshot } from './host-api.ts'
import type { PromptToolTranslate } from '../locales.ts'

interface SnapshotLike<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

interface SessionModelSessionsLike {
  sessionId: string | undefined
  binding(id: string): { session: { projections: { faceOf(key: string): SnapshotLike<unknown> } } } | undefined
  subagentAddress(id: string): unknown
}

type SessionModelSelectFn = (request: {
  sessionId: string
  provider: string
  model: string
  reasoningEffort?: string
}) => Promise<{ ok: true } | { ok: false; error: { code?: string; message?: string } }>

function projectionSelection(value: unknown): SessionModelSnapshot['selection'] {
  if (value === null || typeof value !== 'object') return undefined
  const next = (value as { next?: unknown }).next
  if (next === null || next === undefined || typeof next !== 'object') return undefined
  const record = next as Record<string, unknown>
  const provider = typeof record.provider === 'string' && record.provider.length > 0 ? record.provider : undefined
  const model = typeof record.model === 'string' && record.model.length > 0 ? record.model : undefined
  if (provider === undefined || model === undefined) return undefined
  return {
    provider,
    model,
    ...(typeof record.reasoningEffort === 'string' && record.reasoningEffort.length > 0
      ? { reasoningEffort: record.reasoningEffort }
      : {}),
  }
}

export function createSessionModelFace(sessions: SessionModelSessionsLike, selectModel: SessionModelSelectFn, t: PromptToolTranslate): SessionModelFace {
  const { sessionId } = sessions
  const projection = () => sessionId === undefined ? undefined : sessions.binding(sessionId)?.session.projections.faceOf('modelSelection')
  let cached: SessionModelSnapshot = { selectable: false }
  const snapshot = (): SessionModelSnapshot => {
    const selectable = sessionId !== undefined && sessions.subagentAddress(sessionId) === undefined
    const selection = projectionSelection(projection()?.getSnapshot())
    if (cached.sessionId === sessionId && cached.selectable === selectable
      && cached.selection?.provider === selection?.provider
      && cached.selection?.model === selection?.model
      && cached.selection?.reasoningEffort === selection?.reasoningEffort) return cached
    cached = {
      ...(sessionId === undefined ? {} : { sessionId }),
      selectable,
      ...(selection === undefined ? {} : { selection }),
    }
    return cached
  }
  return {
    snapshot,
    subscribe(listener) {
      return projection()?.subscribe(listener) ?? (() => {})
    },
    async select(selection) {
      if (sessionId === undefined) throw new Error(t('store.noSession'))
      const result = await selectModel({ sessionId, ...selection })
      if (!result.ok) throw new Error(`${result.error.code ?? 'session/model-unavailable'}: ${result.error.message ?? t('store.selectModelFailed')}`)
    },
  }
}
