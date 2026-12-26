import type { IncomingMessage } from 'node:http'
import type { BridgeHandlers } from '../bridge-routes.ts'
import { readActivityItemId, readSessionActivityQueryId, type SessionActivitySnapshotEvent } from '../../shared/session-activities.ts'
import type { SessionActivitiesService } from '../session-activities.ts'

const SSE_HEARTBEAT_MS = 25_000

function readStreamSessionId(req: IncomingMessage): string | undefined {
  try {
    const rawUrl = req.url ?? ''
    const url = new URL(rawUrl, 'http://127.0.0.1')
    const values = url.searchParams.getAll('sessionId')
    if (values.length !== 1) return undefined
    return readSessionActivityQueryId(values[0])
  } catch {
    return undefined
  }
}

export function sessionActivityRoutes(resources: DisposableStack, sessionActivities: () => SessionActivitiesService | undefined) {
  const activeStreams = new Set<() => void>()
  resources.defer(() => {
    for (const close of activeStreams) close()
  })
  return {
    sessionActivityStop: async tx => {
      const sessionId = readSessionActivityQueryId(tx.record.sessionId)
      const itemId = readActivityItemId(tx.record.itemId)
      if (sessionId === undefined || itemId === undefined) {
        tx.write(400, {
          ok: false,
          code: 'bridge-request-invalid',
          message: 'sessionId 与 itemId 必须为合法非空字符串',
        })
        return
      }
      const service = sessionActivities()
      const stopped = service === undefined ? false : await service.stop(sessionId, itemId)
      tx.write(200, { ok: true, value: { stopped } })
    },
    sessionActivityStream(tx) {
      const { req } = tx
      const sessionId = readStreamSessionId(req)
      if (sessionId === undefined) {
        tx.write(400, { ok: false, code: 'bridge-request-invalid', message: 'sessionId 查询参数缺失或非法' })
        return
      }
      const service = sessionActivities()
      const initial = service?.snapshot(sessionId) ?? { sessionId, revision: 0, updatedAt: Date.now(), items: [] }
      const res = tx.openEventStream()
      let closed = false
      let unsubscribe: (() => void) | undefined
      let lastRevision = -1

      const cleanup = (): void => {
        if (closed) return
        closed = true
        activeStreams.delete(cleanup)
        clearInterval(heartbeat)
        try {
          unsubscribe?.()
        } catch {
        }
        unsubscribe = undefined
        if (typeof req.off === 'function') req.off('close', cleanup)
        if (typeof res.off === 'function') {
          res.off('close', cleanup)
          res.off('error', cleanup)
        }
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.end()
          } catch {
          }
        }
      }

      const writeChunk = (chunk: string): boolean => {
        if (closed || res.writableEnded || res.destroyed) {
          cleanup()
          return false
        }
        try {
          res.write(chunk)
          return true
        } catch {
          cleanup()
          return false
        }
      }

      const writeSnapshot = (snapshot: SessionActivitySnapshotEvent): void => {
        if (snapshot.revision === lastRevision && lastRevision >= 0) return
        lastRevision = snapshot.revision
        writeChunk(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`)
      }

      const heartbeat = setInterval(() => {
        writeChunk(': keepalive\n\n')
      }, SSE_HEARTBEAT_MS)
      heartbeat.unref()

      activeStreams.add(cleanup)
      if (typeof req.on === 'function') req.on('close', cleanup)
      if (typeof res.on === 'function') {
        res.on('close', cleanup)
        res.on('error', cleanup)
      }

      try {
        writeSnapshot(initial)
        if (closed) return
        unsubscribe = service?.subscribe(sessionId, writeSnapshot)
        if (closed) unsubscribe?.()
      } catch (error) {
        cleanup()
        throw error
      }
    },
  } satisfies BridgeHandlers
}
