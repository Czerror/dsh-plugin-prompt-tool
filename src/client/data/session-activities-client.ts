import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type {
  SessionPanelActivityItem,
  SessionPanelActivityItemAction,
  SessionPanelActivityItemDetails,
} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import { SETTINGS_BRIDGE_PREFIX } from '../../shared/bridge-contract.ts'
import {
  SESSION_ACTIVITIES_STREAM_PATH,
  type SessionActivityItemSnapshot,
  type SessionActivityNavigateTarget,
  type SessionActivitySnapshotEvent,
} from '../../shared/session-activities.ts'
import { bridgeCall } from './bridge-client.ts'

export interface SessionActivityMessageEventLike {
  readonly data: string
}

export interface SessionActivityEventSourceLike {
  addEventListener(type: string, listener: (event: SessionActivityMessageEventLike) => void): void
  removeEventListener?(type: string, listener: (event: SessionActivityMessageEventLike) => void): void
  close(): void
}

export interface SessionActivitiesClientOptions {
  readonly baseUrl?: string
  readonly createEventSource?: (url: string) => SessionActivityEventSourceLike
  readonly stopItem?: (sessionId: string, itemId: string) => Promise<boolean>
  readonly onNavigate?: (target: SessionActivityNavigateTarget, sessionId: string) => void
  readonly formatProducerLabel?: (label: string) => string
  readonly baseDelayMs?: number
  readonly maxDelayMs?: number
  readonly maxRetries?: number
}

export interface SessionActivitiesClient {
  observe(sessionId: string): ObservableSnapshot<readonly SessionPanelActivityItem[]>
  navigationTarget(sessionId: string, itemId: string): SessionActivityNavigateTarget | undefined
  reset(): void
  dispose(): void
}

interface SessionStreamEntry {
  readonly sessionId: string
  readonly listeners: Set<() => void>
  readonly stopCallbacks: Map<string, () => Promise<boolean>>
  readonly navCallbacks: Map<string, {
    readonly target: SessionActivityNavigateTarget
    readonly action: SessionPanelActivityItemAction
  }>
  items: readonly SessionPanelActivityItem[]
  source: SessionActivityEventSourceLike | undefined
  detachSource: (() => void) | undefined
  reconnectTimer: ReturnType<typeof setTimeout> | undefined
  retries: number
}

const DEFAULT_BASE_DELAY_MS = 500
const DEFAULT_MAX_DELAY_MS = 30_000
const DEFAULT_MAX_RETRIES = 8

function defaultCreateEventSource(url: string): SessionActivityEventSourceLike | undefined {
  const Factory = (globalThis as { EventSource?: new (url: string) => SessionActivityEventSourceLike }).EventSource
  return typeof Factory === 'function' ? new Factory(url) : undefined
}

async function defaultStopItem(sessionId: string, itemId: string): Promise<boolean> {
  const response = await bridgeCall('sessionActivityStop', { sessionId, itemId })
  return response.ok && response.value.stopped === true
}

function buildItemDetails(
  item: SessionActivityItemSnapshot,
  formatProducerLabel?: (label: string) => string,
): SessionPanelActivityItemDetails | undefined {
  const details = item.details
  const rawLabel = details?.producerLabel ?? item.producerLabel
  const labelLine = typeof rawLabel === 'string' && rawLabel.length > 0
    ? (formatProducerLabel ? formatProducerLabel(rawLabel) : rawLabel)
    : undefined
  const baseLines = details?.description ?? []
  const description: string[] = []
  if (labelLine !== undefined && !baseLines.includes(labelLine)) {
    description.push(labelLine)
  }
  for (const line of baseLines) description.push(line)

  if (
    details?.title === undefined
    && details?.statusText === undefined
    && details?.usage === undefined
    && description.length === 0
  ) {
    return undefined
  }
  return {
    ...(details?.title === undefined ? {} : { title: details.title }),
    ...(details?.statusText === undefined ? {} : { statusText: details.statusText }),
    ...(description.length > 0 ? { description } : {}),
    ...(details?.usage === undefined ? {} : { usage: details.usage }),
  }
}

export function createSessionActivitiesClient(
  options: SessionActivitiesClientOptions = {},
): SessionActivitiesClient {
  const baseUrl = options.baseUrl ?? ''
  const createEventSource = options.createEventSource ?? defaultCreateEventSource
  const stopItem = options.stopItem ?? defaultStopItem
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES

  const sessions = new Map<string, SessionStreamEntry>()
  let disposed = false

  const closeConnection = (entry: SessionStreamEntry): void => {
    if (entry.reconnectTimer !== undefined) {
      clearTimeout(entry.reconnectTimer)
      entry.reconnectTimer = undefined
    }
    if (entry.detachSource !== undefined) {
      try {
        entry.detachSource()
      } catch {
      }
      entry.detachSource = undefined
    }
    if (entry.source !== undefined) {
      try {
        entry.source.close()
      } catch {
      }
      entry.source = undefined
    }
  }

  const notifyListeners = (entry: SessionStreamEntry): void => {
    for (const listener of Array.from(entry.listeners)) {
      try {
        listener()
      } catch {
      }
    }
  }

  const mapSnapshotItems = (
    entry: SessionStreamEntry,
    rawItems: readonly SessionActivityItemSnapshot[],
  ): readonly SessionPanelActivityItem[] => {
    const activeStopIds = new Set<string>()
    const activeNavIds = new Set<string>()
    const mapped: SessionPanelActivityItem[] = rawItems.map((item) => {
      let onStop: (() => Promise<boolean>) | undefined
      if (item.stoppable === true) {
        activeStopIds.add(item.id)
        onStop = entry.stopCallbacks.get(item.id)
        if (onStop === undefined) {
          const itemId = item.id
          onStop = () => stopItem(entry.sessionId, itemId)
          entry.stopCallbacks.set(item.id, onStop)
        }
      }

      let action: SessionPanelActivityItemAction | undefined
      if (item.navigate !== undefined && options.onNavigate !== undefined) {
        const navigateTarget = item.navigate
        activeNavIds.add(item.id)
        const cached = entry.navCallbacks.get(item.id)
        if (cached !== undefined && cached.target.kind === navigateTarget.kind
          && cached.target.moduleId === navigateTarget.moduleId && cached.target.placement === navigateTarget.placement) {
          action = cached.action
        } else {
          const onNavigate = options.onNavigate
          action = {
            kind: 'goto',
            onClick: () => onNavigate(navigateTarget, entry.sessionId),
          }
          entry.navCallbacks.set(item.id, { target: navigateTarget, action })
        }
      }

      const details = buildItemDetails(item, options.formatProducerLabel)
      return {
        id: item.id,
        status: item.status,
        text: item.text,
        ...(item.icon === undefined ? {} : { icon: item.icon }),
        ...(item.time === undefined ? {} : { time: item.time }),
        ...(item.weight === undefined ? {} : { weight: item.weight }),
        ...(onStop === undefined ? {} : { onStop }),
        ...(action === undefined ? {} : { action }),
        ...(details === undefined ? {} : { details }),
      }
    })

    for (const key of entry.stopCallbacks.keys()) {
      if (!activeStopIds.has(key)) entry.stopCallbacks.delete(key)
    }
    for (const key of entry.navCallbacks.keys()) {
      if (!activeNavIds.has(key)) entry.navCallbacks.delete(key)
    }
    return mapped
  }

  const scheduleReconnect = (entry: SessionStreamEntry): void => {
    if (disposed || entry.listeners.size === 0 || entry.reconnectTimer !== undefined) return
    if (entry.retries >= maxRetries) return
    const delay = Math.min(maxDelayMs, baseDelayMs * (2 ** entry.retries))
    entry.retries += 1
    const timer = setTimeout(() => {
      entry.reconnectTimer = undefined
      if (disposed || entry.listeners.size === 0) return
      connect(entry)
    }, delay)
    const unref = (timer as unknown as { unref?: () => void }).unref
    if (typeof unref === 'function') unref.call(timer)
    entry.reconnectTimer = timer
  }

  const connect = (entry: SessionStreamEntry): void => {
    if (disposed || entry.listeners.size === 0) return
    closeConnection(entry)
    const streamUrl = `${baseUrl}${SETTINGS_BRIDGE_PREFIX}${SESSION_ACTIVITIES_STREAM_PATH}?sessionId=${encodeURIComponent(entry.sessionId)}`
    const source = createEventSource(streamUrl)
    if (source === undefined) return
    entry.source = source
    let lastRevision = -1

    const onOpen = (): void => {
      entry.retries = 0
    }
    const onSnapshot = (event: SessionActivityMessageEventLike): void => {
      if (disposed || entry.source !== source) return
      let parsed: unknown
      try {
        parsed = JSON.parse(event.data) as unknown
      } catch {
        return
      }
      if (parsed === null || typeof parsed !== 'object') return
      const payload = parsed as Partial<SessionActivitySnapshotEvent>
      if (payload.sessionId !== entry.sessionId || !Array.isArray(payload.items)) return
      entry.retries = 0
      if (typeof payload.revision === 'number' && payload.revision === lastRevision && lastRevision >= 0) {
        return
      }
      if (typeof payload.revision === 'number') lastRevision = payload.revision
      entry.items = mapSnapshotItems(entry, payload.items)
      notifyListeners(entry)
    }
    const onError = (): void => {
      if (entry.source !== source) return
      closeConnection(entry)
      scheduleReconnect(entry)
    }

    source.addEventListener('open', onOpen)
    source.addEventListener('snapshot', onSnapshot)
    source.addEventListener('error', onError)
    entry.detachSource = () => {
      source.removeEventListener?.('open', onOpen)
      source.removeEventListener?.('snapshot', onSnapshot)
      source.removeEventListener?.('error', onError)
    }
  }

  const getOrCreateEntry = (sessionId: string): SessionStreamEntry => {
    let entry = sessions.get(sessionId)
    if (entry === undefined) {
      entry = {
        sessionId,
        listeners: new Set(),
        stopCallbacks: new Map(),
        navCallbacks: new Map(),
        items: [],
        source: undefined,
        detachSource: undefined,
        reconnectTimer: undefined,
        retries: 0,
      }
      sessions.set(sessionId, entry)
    }
    return entry
  }

  const observe = (sessionId: string): ObservableSnapshot<readonly SessionPanelActivityItem[]> => {
    const empty: readonly SessionPanelActivityItem[] = []
    return {
      getSnapshot: () => {
        if (disposed) return empty
        return sessions.get(sessionId)?.items ?? empty
      },
      subscribe: (listener) => {
        if (disposed) return () => {}
        const entry = getOrCreateEntry(sessionId)
        const wasEmpty = entry.listeners.size === 0
        entry.listeners.add(listener)
        if (wasEmpty) connect(entry)
        let released = false
        return () => {
          if (released) return
          released = true
          entry.listeners.delete(listener)
          if (entry.listeners.size > 0) return
          closeConnection(entry)
          entry.items = []
          entry.retries = 0
          entry.stopCallbacks.clear()
          entry.navCallbacks.clear()
          sessions.delete(sessionId)
        }
      },
    }
  }

  const reset = (): void => {
    if (disposed) return
    for (const entry of sessions.values()) {
      if (entry.listeners.size === 0) continue
      entry.retries = 0
      closeConnection(entry)
      connect(entry)
    }
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    for (const entry of sessions.values()) {
      closeConnection(entry)
      entry.listeners.clear()
      entry.stopCallbacks.clear()
      entry.navCallbacks.clear()
      entry.items = []
    }
    sessions.clear()
  }

  return {
    observe,
    navigationTarget: (sessionId, itemId) => sessions.get(sessionId)?.navCallbacks.get(itemId)?.target,
    reset,
    dispose,
  }
}
