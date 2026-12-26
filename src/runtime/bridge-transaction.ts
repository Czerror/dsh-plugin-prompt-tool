import type { IncomingMessage, ServerResponse } from 'node:http'
import { MAX_BRIDGE_BODY_BYTES } from '../shared/bridge-contract.ts'
import { failureReason, record as isRecord } from '../shared/values.ts'

function writeBridgeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'referrer-policy': 'no-referrer' })
  res.end(payload)
}

const loopbackNames = new Set(['localhost', '127.0.0.1', '[::1]'])

function isLoopbackRequest(req: IncomingMessage): boolean {
  const address = req.socket.remoteAddress
  if (address !== '127.0.0.1' && address !== '::1' && address !== '::ffff:127.0.0.1') return false
  const { host, origin } = req.headers
  if (typeof host !== 'string') return false
  try {
    const target = new URL('http://' + host)
    if (!loopbackNames.has(target.hostname)) return false
    if (origin === undefined) return true
    const source = new URL(origin)
    if (source.protocol !== 'http:' && source.protocol !== 'https:') return false
    const port = source.port || (source.protocol === 'https:' ? '443' : '80')
    return loopbackNames.has(source.hostname) && port === (target.port || '80')
  } catch {
    return false
  }
}

async function readBridgeBody(req: IncomingMessage, res: ServerResponse): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.length
    if (size > MAX_BRIDGE_BODY_BYTES) chunks.length = 0
    else chunks.push(bytes)
  }
  if (size > MAX_BRIDGE_BODY_BYTES) {
    writeBridgeJson(res, 413, {
      ok: false,
      code: 'bridge-body-too-large',
      message: `请求载荷超过 ${Math.round(MAX_BRIDGE_BODY_BYTES / 1024 / 1024)}MB 上限（已收到 ${size} 字节）`,
    })
    return
  }
  if (!size) return {}
  const data = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, size)
  let body: unknown
  try {
    body = JSON.parse(data.toString('utf8'))
  } catch {
    writeBridgeJson(res, 400, { ok: false, code: 'bridge-request-invalid', message: 'malformed JSON body' })
    return
  }
  if (isRecord(body)) return body
  writeBridgeJson(res, 400, { ok: false, code: 'bridge-request-invalid', message: 'request body must be an object' })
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
    const record = mode === 'json' ? await readBridgeBody(req, res) : {}
    if (record === undefined) return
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
