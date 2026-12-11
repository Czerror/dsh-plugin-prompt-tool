import type { Context } from '@deepseek-ai/cordis'
import type {
  SessionActivityDetails,
  SessionActivityItemSnapshot,
  SessionActivityNavigateTarget,
  SessionActivitySnapshotEvent,
  SessionActivityStatus,
} from '../shared/session-activities.ts'

export const MAX_SESSION_ACTIVITY_ITEMS = 64

export interface SessionActivityProducerItem {
  readonly id: string
  readonly status: SessionActivityStatus
  readonly text: string
  readonly time?: number | string | null
  readonly icon?: string
  readonly weight?: number
  readonly stoppable?: boolean
  readonly navigate?: SessionActivityNavigateTarget
  readonly details?: SessionActivityDetails
}

export interface SessionActivityProducer {
  readonly id: string
  readonly label?: string
  list(sessionId: string): readonly SessionActivityProducerItem[]
  stop?(sessionId: string, itemId: string): boolean | Promise<boolean>
  subscribe?(listener: (sessionId?: string) => void): () => void
}

export type SessionActivityListener = (event: SessionActivitySnapshotEvent) => void

export interface SessionActivitiesService {
  registerProducer(producer: SessionActivityProducer): () => void
  snapshot(sessionId: string): SessionActivitySnapshotEvent
  subscribe(sessionId: string, listener: SessionActivityListener): () => void
  stop(sessionId: string, itemId: string): Promise<boolean>
  dispose(): void
}

export interface PushSessionActivityProducerHandle {
  readonly producer: SessionActivityProducer
  set(sessionId: string, items: readonly SessionActivityProducerItem[]): void
  clear(sessionId: string): void
  notify(sessionId?: string): void
  dispose(): void
}

const STATUS_PRIORITY: Record<SessionActivityStatus, number> = {
  attention: 0,
  running: 1,
  waiting: 2,
  done: 3,
  failed: 3,
  canceled: 3,
  inactive: 3,
}

export function encodeSessionActivityItemId(producerId: string, localId: string): string {
  return `${encodeURIComponent(producerId)}:${localId}`
}

export function decodeSessionActivityItemId(
  compositeId: string,
): { producerId: string; localId: string } | undefined {
  const separator = compositeId.indexOf(':')
  if (separator <= 0 || separator === compositeId.length - 1) return undefined
  const rawProducer = compositeId.slice(0, separator)
  const localId = compositeId.slice(separator + 1)
  try {
    const producerId = decodeURIComponent(rawProducer)
    return producerId.length > 0 && localId.length > 0 ? { producerId, localId } : undefined
  } catch {
    return undefined
  }
}

function normalizeDetails(
  details: SessionActivityDetails | undefined,
  producerLabel: string | undefined,
): SessionActivityDetails | undefined {
  if (details === undefined && producerLabel === undefined) return undefined
  const label = details?.producerLabel ?? producerLabel
  return {
    ...(details?.title === undefined ? {} : { title: details.title }),
    ...(details?.statusText === undefined ? {} : { statusText: details.statusText }),
    ...(details?.description === undefined ? {} : { description: [...details.description] }),
    ...(details?.usage === undefined
      ? {}
      : {
          usage: {
            ...(details.usage.tokens === undefined ? {} : { tokens: details.usage.tokens }),
            ...(details.usage.durationMs === undefined ? {} : { durationMs: details.usage.durationMs }),
          },
        }),
    ...(label === undefined ? {} : { producerLabel: label }),
  }
}

function normalizeNavigate(navigate: SessionActivityNavigateTarget | undefined): SessionActivityNavigateTarget | undefined {
  if (navigate === undefined) return undefined
  return {
    ...(navigate.kind === undefined ? {} : { kind: navigate.kind }),
    ...(navigate.moduleId === undefined ? {} : { moduleId: navigate.moduleId }),
    ...(navigate.placement === undefined ? {} : { placement: navigate.placement }),
  }
}

function normalizeItem(
  producer: SessionActivityProducer,
  item: SessionActivityProducerItem,
): SessionActivityItemSnapshot {
  const details = normalizeDetails(item.details, producer.label)
  const navigate = normalizeNavigate(item.navigate)
  return {
    id: encodeSessionActivityItemId(producer.id, item.id),
    producerId: producer.id,
    ...(producer.label === undefined ? {} : { producerLabel: producer.label }),
    status: item.status,
    text: item.text,
    ...(item.time === undefined ? {} : { time: item.time }),
    ...(item.icon === undefined ? {} : { icon: item.icon }),
    ...(item.weight === undefined ? {} : { weight: item.weight }),
    ...(item.stoppable === undefined ? {} : { stoppable: item.stoppable }),
    ...(navigate === undefined ? {} : { navigate }),
    ...(details === undefined ? {} : { details }),
  }
}

function compareItems(left: SessionActivityItemSnapshot, right: SessionActivityItemSnapshot): number {
  const tierDiff = STATUS_PRIORITY[left.status] - STATUS_PRIORITY[right.status]
  if (tierDiff !== 0) return tierDiff
  const leftTime = typeof left.time === 'number' ? left.time : Number.NEGATIVE_INFINITY
  const rightTime = typeof right.time === 'number' ? right.time : Number.NEGATIVE_INFINITY
  if (leftTime !== rightTime) return rightTime - leftTime
  return 0
}

export function createPushSessionActivityProducer(options: {
  id: string
  label?: string
  stop?: (sessionId: string, itemId: string) => boolean | Promise<boolean>
}): PushSessionActivityProducerHandle {
  const itemsBySession = new Map<string, readonly SessionActivityProducerItem[]>()
  const listeners = new Set<(sessionId?: string) => void>()
  let disposed = false

  const emit = (sessionId?: string): void => {
    if (disposed) return
    for (const listener of Array.from(listeners)) {
      try {
        listener(sessionId)
      } catch {
      }
    }
  }

  return {
    producer: {
      id: options.id,
      ...(options.label === undefined ? {} : { label: options.label }),
      list: (sessionId) => itemsBySession.get(sessionId) ?? [],
      ...(options.stop === undefined ? {} : { stop: options.stop }),
      subscribe: (listener) => {
        if (disposed) return () => {}
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    set(sessionId, items) {
      if (disposed) return
      itemsBySession.set(sessionId, [...items])
      emit(sessionId)
    },
    clear(sessionId) {
      if (disposed || !itemsBySession.delete(sessionId)) return
      emit(sessionId)
    },
    notify(sessionId) {
      emit(sessionId)
    },
    dispose() {
      if (disposed) return
      disposed = true
      itemsBySession.clear()
      listeners.clear()
    },
  }
}

interface ProducerEntry {
  readonly producer: SessionActivityProducer
  readonly unsubscribe?: () => void
}

interface SessionSnapshotState {
  revision: number
  signature: string
  snapshot: SessionActivitySnapshotEvent
}

export function installSessionActivities(ctx: Context): SessionActivitiesService {
  const producers = new Map<string, ProducerEntry>()
  const subscribers = new Map<string, Set<SessionActivityListener>>()
  const sessionStates = new Map<string, SessionSnapshotState>()
  let disposed = false

  const warn = (message: string): void => {
    try {
      ctx.logger?.warn?.(message)
    } catch {
    }
  }

  const collectItems = (sessionId: string): readonly SessionActivityItemSnapshot[] => {
    const items: SessionActivityItemSnapshot[] = []
    for (const { producer } of producers.values()) {
      let listed: readonly SessionActivityProducerItem[]
      try {
        listed = producer.list(sessionId)
      } catch (error) {
        warn(`session-activities producer "${producer.id}" list failed: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      if (!Array.isArray(listed)) continue
      for (const rawItem of listed) {
        if (rawItem === null || typeof rawItem !== 'object' || typeof rawItem.id !== 'string' || rawItem.id.length === 0) continue
        items.push(normalizeItem(producer, rawItem))
      }
    }
    items.sort(compareItems)
    return items.length > MAX_SESSION_ACTIVITY_ITEMS ? items.slice(0, MAX_SESSION_ACTIVITY_ITEMS) : items
  }

  const reconcileSession = (sessionId: string): { changed: boolean; snapshot: SessionActivitySnapshotEvent } => {
    const items = collectItems(sessionId)
    const signature = JSON.stringify(items)
    const previous = sessionStates.get(sessionId)
    if (previous !== undefined && previous.signature === signature) {
      return { changed: false, snapshot: previous.snapshot }
    }
    const hasSubscribers = (subscribers.get(sessionId)?.size ?? 0) > 0
    if (previous === undefined && items.length === 0 && !hasSubscribers) {
      return {
        changed: false,
        snapshot: { sessionId, revision: 0, updatedAt: Date.now(), items: [] },
      }
    }
    const revision = (previous?.revision ?? 0) + 1
    const snapshot: SessionActivitySnapshotEvent = {
      sessionId,
      revision,
      updatedAt: Date.now(),
      items,
    }
    sessionStates.set(sessionId, { revision, signature, snapshot })
    return { changed: true, snapshot }
  }

  const dispatchSession = (sessionId: string): void => {
    if (disposed) return
    const listeners = subscribers.get(sessionId)
    const hasSubscribers = (listeners?.size ?? 0) > 0
    if (!hasSubscribers && !sessionStates.has(sessionId)) return
    const { changed, snapshot } = reconcileSession(sessionId)
    if (!changed || listeners === undefined || listeners.size === 0) return
    for (const listener of Array.from(listeners)) {
      try {
        listener(snapshot)
      } catch (error) {
        warn(`session-activities subscriber failed for "${sessionId}": ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  const notifySession = (sessionId?: string): void => {
    if (disposed) return
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      dispatchSession(sessionId)
      return
    }
    const affected = new Set<string>([...sessionStates.keys(), ...subscribers.keys()])
    for (const id of affected) dispatchSession(id)
  }

  const registerProducer = (producer: SessionActivityProducer): (() => void) => {
    if (disposed) return () => {}
    if (typeof producer.id !== 'string' || producer.id.length === 0) {
      throw new TypeError('session-activities: producer.id must be a non-empty string')
    }
    if (producers.has(producer.id)) {
      throw new Error(`session-activities: producer "${producer.id}" is already registered`)
    }
    const entry: ProducerEntry = {
      producer,
      unsubscribe: producer.subscribe?.((changedSessionId) => {
        notifySession(changedSessionId)
      }),
    }
    producers.set(producer.id, entry)
    notifySession(undefined)
    let released = false
    return () => {
      if (released || producers.get(producer.id) !== entry) return
      released = true
      producers.delete(producer.id)
      try {
        entry.unsubscribe?.()
      } catch {
      }
      notifySession(undefined)
    }
  }

  const snapshot = (sessionId: string): SessionActivitySnapshotEvent => {
    if (disposed) return { sessionId, revision: 0, updatedAt: Date.now(), items: [] }
    return reconcileSession(sessionId).snapshot
  }

  const subscribe = (sessionId: string, listener: SessionActivityListener): (() => void) => {
    if (disposed) return () => {}
    let listeners = subscribers.get(sessionId)
    if (listeners === undefined) {
      listeners = new Set()
      subscribers.set(sessionId, listeners)
    }
    listeners.add(listener)
    reconcileSession(sessionId)
    let released = false
    return () => {
      if (released) return
      released = true
      const current = subscribers.get(sessionId)
      if (current === undefined) return
      current.delete(listener)
      if (current.size === 0) subscribers.delete(sessionId)
    }
  }

  const stop = async (sessionId: string, itemId: string): Promise<boolean> => {
    if (disposed) return false
    const decoded = decodeSessionActivityItemId(itemId)
    if (decoded === undefined) return false
    const entry = producers.get(decoded.producerId)
    if (entry === undefined || typeof entry.producer.stop !== 'function') return false
    const stopped = Boolean(await entry.producer.stop(sessionId, decoded.localId))
    notifySession(sessionId)
    return stopped
  }

  const offDisposed = (ctx as { on?: (event: string, listener: (payload: { agent?: { session?: { id?: unknown }; id?: unknown } }) => void) => () => void }).on?.(
    'agent/disposed',
    ({ agent }) => {
      const sessionId = typeof agent?.session?.id === 'string'
        ? agent.session.id
        : typeof agent?.id === 'string'
          ? agent.id
          : undefined
      if (sessionId === undefined || sessionId.length === 0) return
      if ((subscribers.get(sessionId)?.size ?? 0) > 0) {
        dispatchSession(sessionId)
        return
      }
      sessionStates.delete(sessionId)
    },
  )

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    try {
      offDisposed?.()
    } catch {
    }
    for (const entry of producers.values()) {
      try {
        entry.unsubscribe?.()
      } catch {
      }
    }
    producers.clear()
    subscribers.clear()
    sessionStates.clear()
  }

  if (typeof (ctx as { effect?: unknown }).effect === 'function') {
    ctx.effect(() => () => dispose(), 'prompt-tool: session activities')
  }

  return {
    registerProducer,
    snapshot,
    subscribe,
    stop,
    dispose,
  }
}
