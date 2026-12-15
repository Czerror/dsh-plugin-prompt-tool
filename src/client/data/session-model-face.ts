import type { SessionModelFace, SessionModelSnapshot } from './host-api.ts'
import type { PromptToolTranslate } from '../locales.ts'

interface SnapshotLike<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

interface SessionModelSessionsLike {
  currentSessionId(): string | undefined
  subscribeCurrent(listener: () => void): () => void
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
  let cached: SessionModelSnapshot = { selectable: false }
  const snapshot = (): SessionModelSnapshot => {
    const sessionId = sessions.currentSessionId()
    const selectable = sessionId !== undefined && sessions.subagentAddress(sessionId) === undefined
    const selection = sessionId === undefined
      ? undefined
      : projectionSelection(sessions.binding(sessionId)?.session.projections.faceOf('modelSelection').getSnapshot())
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
      let watched: string | undefined
      let stopProjection: (() => void) | undefined
      const watchCurrent = (): void => {
        const id = sessions.currentSessionId()
        if (id === watched) return
        watched = id
        stopProjection?.()
        stopProjection = undefined
        if (id !== undefined) {
          stopProjection = sessions.binding(id)?.session.projections.faceOf('modelSelection').subscribe(listener)
        }
      }
      watchCurrent()
      const stopList = sessions.subscribeCurrent(() => {
        watchCurrent()
        listener()
      })
      return () => {
        stopList()
        stopProjection?.()
      }
    },
    async select(selection) {
      const sessionId = sessions.currentSessionId()
      if (sessionId === undefined) throw new Error(t('store.noSession'))
      const result = await selectModel({ sessionId, ...selection })
      if (!result.ok) throw new Error(`${result.error.code ?? 'session/model-unavailable'}: ${result.error.message ?? t('store.selectModelFailed')}`)
    },
  }
}
