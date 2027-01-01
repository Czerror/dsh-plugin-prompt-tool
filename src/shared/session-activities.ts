export const BUILTIN_ACTIVITY_STATES = {
  'memory-overview': ['pending'],
  'memory-assisted': ['backlog', 'preparing', 'generating', 'candidate', 'published', 'cancelled', 'failed', 'unavailable', 'missing-evidence'],
  'memory-maintenance': ['idle', 'waiting', 'indexing', 'refreshing', 'deferred', 'done', 'failed', 'canceled'],
} as const

export function canonicalActivityId(id: string) {
  return id === 'soul-overview' || id === 'soul-assisted' || id === 'soul-maintenance' ? 'memory-' + id.slice(5) : id
}

export type SessionActivityStatus =
  | 'running'
  | 'attention'
  | 'waiting'
  | 'done'
  | 'failed'
  | 'canceled'
  | 'inactive'

interface SessionActivityUsage {
  readonly tokens?: number
  readonly durationMs?: number
}

export interface SessionActivityDetails {
  readonly title?: string | null
  readonly statusText?: string
  readonly description?: readonly string[]
  readonly usage?: SessionActivityUsage
  readonly producerLabel?: string
}

export interface SessionActivityNavigateTarget {
  readonly kind?: 'workbench' | 'memory-organize'
  readonly moduleId?: string
  readonly placement?: 'sidebar' | 'main'
}

export interface SessionActivityItemSnapshot {
  readonly state?: string
  readonly value?: string
  readonly id: string
  readonly producerId: string
  readonly producerLabel?: string
  readonly status: SessionActivityStatus
  readonly text: string
  readonly time?: number | string | null
  readonly icon?: string
  readonly weight?: number
  readonly stoppable?: boolean
  readonly navigate?: SessionActivityNavigateTarget
  readonly details?: SessionActivityDetails
}

export interface SessionActivitySnapshotEvent {
  readonly sessionId: string
  readonly revision: number
  readonly updatedAt: number
  readonly items: readonly SessionActivityItemSnapshot[]
}

export const SESSION_ACTIVITIES_STREAM_PATH = '/session-activities/stream' as const

const MAX_SESSION_ACTIVITY_QUERY_ID_LENGTH = 256

export const readSessionActivityQueryId = (raw: unknown) => activityId(raw, MAX_SESSION_ACTIVITY_QUERY_ID_LENGTH)
export const readActivityItemId = (raw: unknown) => activityId(raw, 1024)

function activityId(raw: unknown, max: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  if (raw.length === 0 || raw.length > max) return undefined
  if (raw.trim() !== raw) return undefined
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return undefined
  }
  return raw
}
