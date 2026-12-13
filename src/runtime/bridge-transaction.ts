import type { IncomingMessage, ServerResponse } from 'node:http'
import { MAX_BRIDGE_BODY_BYTES } from '../shared/bridge-contract.ts'
import { failureReason, record as isRecord } from '../host/module-write.ts'

function writeBridgeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'referrer-policy': 'no-referrer' })
  res.end(payload)
}

function isLoopbackRequest(req: IncomingMessage): boolean {
  const address = req.socket.remoteAddress
  if (address !== '127.0.0.1' && address !== '::1' && address !== '::ffff:127.0.0.1') return false
  const host = req.headers.host
  if (typeof host !== 'string') return false
  try {
    const hostname = new URL('http://' + host).hostname
    if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '[::1]') return false
  } catch {
    return false
  }
  const origin = req.headers.origin
  if (origin !== undefined) {
    try {
      const originUrl = new URL(origin)
      if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false
      const originHost = originUrl.hostname
      if (originHost !== '127.0.0.1' && originHost !== 'localhost' && originHost !== '[::1]') return false
      const originPort = originUrl.port.length > 0 ? originUrl.port : (originUrl.protocol === 'https:' ? '443' : '80')
      const hostUrl = new URL('http://' + host)
      const hostPort = hostUrl.port.length > 0 ? hostUrl.port : '80'
      if (originPort !== hostPort) return false
    } catch {
      return false
    }
  }
  return true
}

async function readBridgeBody(
  req: IncomingMessage,
): Promise<{ body: unknown; tooLarge: boolean; invalidJson: boolean; receivedBytes: number }> {
  const chunks: Buffer[] = []
  let size = 0
  let overflow = false
  for await (const chunk of req) {
    if (overflow) continue
    const buffer = chunk as Buffer
    size += buffer.length
    if (size > MAX_BRIDGE_BODY_BYTES) {
      overflow = true
      chunks.length = 0
      continue
    }
    chunks.push(buffer)
  }
  if (overflow) return { body: undefined, tooLarge: true, invalidJson: false, receivedBytes: size }
  if (size === 0) return { body: undefined, tooLarge: false, invalidJson: false, receivedBytes: 0 }
  try {
    return { body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown, tooLarge: false, invalidJson: false, receivedBytes: size }
  } catch {
    return { body: undefined, tooLarge: false, invalidJson: true, receivedBytes: size }
  }
}

function writeBridgeBodyTooLarge(res: ServerResponse, receivedBytes: number): void {
  writeBridgeJson(res, 413, {
    ok: false,
    code: 'bridge-body-too-large',
    message: `请求载荷超过 ${Math.round(MAX_BRIDGE_BODY_BYTES / 1024 / 1024)}MB 上限（已收到 ${receivedBytes} 字节）`,
  })
}

/**
 * 返回 `undefined` 表示「事务已经结束」，调用方必须立即 return。
 */
async function readBridgeBodyForHandler(req: IncomingMessage, res: ServerResponse): Promise<{ body: unknown } | undefined> {
  const result = await readBridgeBody(req)
  if (result.tooLarge) {
    writeBridgeBodyTooLarge(res, result.receivedBytes)
    return undefined
  }
  if (result.invalidJson) {
    writeBridgeJson(res, 400, { ok: false, code: 'bridge-request-invalid', message: 'malformed JSON body' })
    return undefined
  }
  if (result.body !== undefined && !isRecord(result.body)) {
    writeBridgeJson(res, 400, { ok: false, code: 'bridge-request-invalid', message: 'request body must be an object' })
    return undefined
  }
  return { body: result.body }
}

type BridgeBodyMode = 'json' | 'none' | 'event-stream'

export interface BridgeTransaction {
  req: IncomingMessage
  record: Record<string, unknown>
  write(status: number, body: unknown): void
  openEventStream(): ServerResponse
  editDir(): string
}

export interface BridgeRouteSpec {
  body?: BridgeBodyMode
  handle(tx: BridgeTransaction): Promise<void> | void
}

interface BridgeTransactionDeps {
  editDir(req: IncomingMessage): string
}

export function bridgeTransaction(
  spec: BridgeRouteSpec,
  deps: BridgeTransactionDeps,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const mode: BridgeBodyMode = spec.body ?? 'json'
  return async (req, res) => {
    if (!isLoopbackRequest(req)) {
      writeBridgeJson(res, 403, { ok: false, code: 'settings-not-exposed', message: 'loopback requests only' })
      return
    }
    if (req.method !== (mode === 'event-stream' ? 'GET' : 'POST')) {
      writeBridgeJson(res, 405, { ok: false, code: 'settings-not-exposed', message: 'method not allowed: ' + (req.method ?? '') })
      return
    }
    let record: Record<string, unknown> = {}
    if (mode === 'json') {
      const parsed = await readBridgeBodyForHandler(req, res)
      if (parsed === undefined) return
      record = isRecord(parsed.body) ? parsed.body : {}
    }
    let handled = false
    const tx: BridgeTransaction = {
      req,
      record,
      write: (status, body) => { handled = true; writeBridgeJson(res, status, body) },
      openEventStream() {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
          'referrer-policy': 'no-referrer',
        })
        handled = true
        return res
      },
      editDir: () => deps.editDir(req),
    }
    try {
      await spec.handle(tx)
    } catch (error) {
      if (handled) return
      handled = true
      const message = failureReason(error)
      writeBridgeJson(res, 500, { ok: false, code: 'bridge-handler-failed', message })
      return
    }
    if (!handled) writeBridgeJson(res, 500, { ok: false, code: 'bridge-handler-silent', message: 'endpoint handler wrote no response' })
  }
}
