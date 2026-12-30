import type { IncomingMessage } from 'node:http'
import type { ClientHook } from '../../shared/client-hooks.ts'
import type { ClientHooks } from '../client-hooks.ts'
import type { BridgeHandlers } from '../bridge-routes.ts'
import { readActivityItemId, readSessionActivityQueryId, type SessionActivitySnapshotEvent } from '../../shared/session-activities.ts'
import type { SessionActivitiesService } from '../session-activities.ts'

const SSE_HEARTBEAT_MS = 25_000

function readStream(req: IncomingMessage) {
  try {
    const rawUrl = req.url ?? ''
    const url = new URL(rawUrl, 'http://127.0.0.1')
    const values = url.searchParams.getAll('sessionId')
    const hooks = url.searchParams.get('hooks') === '1'
    if (hooks && !values.length) return { hooks }
    const sessionId = values.length === 1 ? readSessionActivityQueryId(values[0]) : undefined
    if (sessionId !== undefined) return { sessionId, hooks }
  } catch {
    return undefined
  }
}

export function sessionActivityRoutes(resources: DisposableStack, sessionActivities: () => SessionActivitiesService | undefined, clientHooks?: ClientHooks) {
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
      const request = readStream(req)
      if (!request) {
        tx.write(400, { ok: false, code: 'bridge-request-invalid', message: 'sessionId 查询参数缺失或非法' })
        return
      }
      const { sessionId, hooks } = request
      const res = tx.openEventStream()
      let closed = false
      const subscriptions = new DisposableStack()
      let lastRevision = -1

      const cleanup = (): void => {
        if (closed) return
        closed = true
        activeStreams.delete(cleanup)
        clearInterval(heartbeat)
        try {
          subscriptions.dispose()
        } catch {
        }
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
        if (hooks && clientHooks) {
          const send = (value: readonly ClientHook[]) => writeChunk(`event: hooks\ndata: ${JSON.stringify(value)}\n\n`)
          subscriptions.defer(clientHooks.subscribe(send))
          send(clientHooks.snapshot())
        }
        if (sessionId !== undefined && !closed) {
          const service = sessionActivities()
          writeSnapshot(service?.snapshot(sessionId) ?? { sessionId, revision: 0, updatedAt: Date.now(), items: [] })
          if (service && !closed) subscriptions.defer(service.subscribe(sessionId, writeSnapshot))
        }
      } catch (error) {
        cleanup()
        throw error
      }
    },
  } satisfies BridgeHandlers
}
