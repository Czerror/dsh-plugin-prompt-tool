import { failureReason } from '../host/module-write.ts'
import type { ActivityFact } from '../engine/session-activity.ts'
import type { Context } from '@deepseek-ai/cordis'
import type {
  SessionActivityDetails,
  SessionActivityItemSnapshot,
  SessionActivityNavigateTarget,
  SessionActivitySnapshotEvent,
  SessionActivityStatus,
} from '../shared/session-activities.ts'

const MAX_SESSION_ACTIVITY_ITEMS = 64

export interface SessionActivityProducerItem {
  readonly state?: string
  readonly activityId?: string
  readonly value?: string
  readonly exposeValue?: boolean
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

interface SessionActivityProducer {
  readonly id: string
  readonly label?: string
  list(sessionId: string): readonly SessionActivityProducerItem[]
  stop?(sessionId: string, itemId: string): boolean | Promise<boolean>
  subscribe?(listener: (sessionId?: string) => void): () => void
}

type SessionActivityListener = (event: SessionActivitySnapshotEvent) => void

export interface SessionActivitiesService {
  facts(sessionId: string, reader: string, modules: readonly string[], activities?: readonly string[]): ActivityFact[]
  registerProducer(producer: SessionActivityProducer): () => void
  snapshot(sessionId: string): SessionActivitySnapshotEvent
  subscribe(sessionId: string, listener: SessionActivityListener): () => void
  stop(sessionId: string, itemId: string): Promise<boolean>
  dispose(): void
}

interface PushSessionActivityProducerHandle {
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

function encodeSessionActivityItemId(producerId: string, localId: string): string {
  return `${encodeURIComponent(producerId)}:${localId}`
}

function decodeSessionActivityItemId(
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
    ...(item.state === undefined ? {} : { state: item.state }),
    ...(item.value === undefined ? {} : { value: item.value }),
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

interface SessionSubscription {
  readonly listeners: Set<SessionActivityListener>
  state?: { signature: string; snapshot: SessionActivitySnapshotEvent }
}

export function installSessionActivities(ctx: Context): SessionActivitiesService {
  const producers = new Map<string, ProducerEntry>()
  const subscriptions = new Map<string, SessionSubscription>()
  let disposed = false

  const warn = (message: string): void => {
    try {
      ctx.logger?.warn?.(message)
    } catch {
    }
  }

  const listItems = (producer: SessionActivityProducer, sessionId: string): readonly SessionActivityProducerItem[] => {
    try {
      const items = producer.list(sessionId)
      return Array.isArray(items) ? items : []
    } catch (error) {
      warn(`session-activities producer "${producer.id}" list failed: ${failureReason(error)}`)
      return []
    }
  }

  const collectItems = (sessionId: string): readonly SessionActivityItemSnapshot[] => {
    const items: SessionActivityItemSnapshot[] = []
    for (const { producer } of producers.values()) {
      for (const rawItem of listItems(producer, sessionId)) {
        if (rawItem === null || typeof rawItem !== 'object' || typeof rawItem.id !== 'string' || rawItem.id.length === 0) continue
        items.push(normalizeItem(producer, rawItem))
      }
    }
    items.sort(compareItems)
    return items.length > MAX_SESSION_ACTIVITY_ITEMS ? items.slice(0, MAX_SESSION_ACTIVITY_ITEMS) : items
  }

  const reconcileSession = (sessionId: string, subscription?: SessionSubscription): SessionActivitySnapshotEvent => {
    const items = collectItems(sessionId)
    const signature = subscription === undefined ? undefined : JSON.stringify(items)
    const previous = subscription?.state
    if (previous !== undefined && previous.signature === signature) return previous.snapshot

    const revision = previous === undefined ? Number(items.length > 0) : previous.snapshot.revision + 1
    const snapshot: SessionActivitySnapshotEvent = {
      sessionId,
      revision,
      updatedAt: Date.now(),
      items,
    }
    if (subscription !== undefined && signature !== undefined) subscription.state = { signature, snapshot }
    return snapshot
  }

  const dispatchSession = (sessionId: string): void => {
    if (disposed) return
    const subscription = subscriptions.get(sessionId)
    if (subscription === undefined) return
    const previous = subscription.state?.snapshot
    const snapshot = reconcileSession(sessionId, subscription)
    if (snapshot === previous) return
    for (const listener of Array.from(subscription.listeners)) {
      try {
        listener(snapshot)
      } catch (error) {
        warn(`session-activities subscriber failed for "${sessionId}": ${failureReason(error)}`)
      }
    }
  }

  const notifySession = (sessionId?: string): void => {
    if (disposed) return
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      dispatchSession(sessionId)
      return
    }
    for (const id of Array.from(subscriptions.keys())) dispatchSession(id)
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
    return reconcileSession(sessionId, subscriptions.get(sessionId))
  }

  const subscribe = (sessionId: string, listener: SessionActivityListener): (() => void) => {
    if (disposed) return () => {}
    let subscription = subscriptions.get(sessionId)
    if (subscription === undefined) {
      subscription = { listeners: new Set() }
      subscriptions.set(sessionId, subscription)
    }
    const notify: SessionActivityListener = (event) => listener(event)
    subscription.listeners.add(notify)
    if (subscription.state === undefined) reconcileSession(sessionId, subscription)
    return () => {
      const current = subscriptions.get(sessionId)
      if (current !== subscription || !current.listeners.delete(notify)) return
      if (current.listeners.size === 0) subscriptions.delete(sessionId)
    }
  }

  const stop = async (sessionId: string, itemId: string): Promise<boolean> => {
    if (disposed) return false
    const decoded = decodeSessionActivityItemId(itemId)
    if (decoded === undefined) return false
    const entry = producers.get(decoded.producerId)
    if (entry === undefined || typeof entry.producer.stop !== 'function') return false
    const stoppable = listItems(entry.producer, sessionId).some(item => item?.id === decoded.localId && item.stoppable === true)
    if (!stoppable || producers.get(decoded.producerId) !== entry) return false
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
      if (sessionId !== undefined) dispatchSession(sessionId)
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
    subscriptions.clear()
  }

  if (typeof (ctx as { effect?: unknown }).effect === 'function') {
    ctx.effect(() => () => dispose(), 'prompt-tool: session activities')
  }

  return {
    registerProducer,
    facts(sessionId, reader, modules, activities) {
      const facts: ActivityFact[] = []
      for (const { producer } of producers.values()) {
        if (activities?.length && producer.id !== 'module-activities' && !activities.includes(producer.id)) continue
        for (const item of listItems(producer, sessionId)) {
          const moduleId = item.navigate?.moduleId
          if (!item.state || !moduleId || !modules.includes(moduleId)) continue
          facts.push({
            moduleId, activityId: item.activityId ?? producer.id, state: item.state, status: item.status,
            name: item.details?.title ?? producer.label ?? producer.id,
            label: item.details?.statusText ?? item.state,
            ...(moduleId === reader || item.exposeValue ? { value: item.value } : {}),
          })
        }
      }
      return facts
    },
    snapshot,
    subscribe,
    stop,
    dispose,
  }
}
