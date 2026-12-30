import type { Context } from '@deepseek-ai/cordis'
import {
  BRIDGE_ENDPOINTS, EDIT_TARGET_HEADER, MODULE_IDENTITY_INVALID, SETTINGS_BRIDGE_PREFIX,
  readSubjectHeader, type BridgeEndpointKey,
} from '../shared/bridge-contract.ts'
import { MAX_MODULE_ID_LENGTH } from '../shared/module-ids.ts'
import { CLIENT_HOOKS_STREAM_PATH } from '../shared/client-hooks.ts'
import { SESSION_ACTIVITIES_STREAM_PATH } from '../shared/session-activities.ts'
import { failureReason } from '../host/module-write.ts'
import type { BridgeDeps } from './bridge-runtime.ts'
import { assertBridgeRequest, requestBodyMode } from './bridge-request-shape.ts'
import { bridgeTransaction, type BridgeTransaction } from './bridge-transaction.ts'
import { gateFor, type GateHandle } from './module-subject-gate.ts'

type Request = BridgeTransaction & { module: GateHandle }
type Handlers = Record<BridgeEndpointKey, (tx: Request) => void | Promise<void>> & {
  clientHooksStream: (tx: BridgeTransaction) => void
  sessionActivityStream: (tx: BridgeTransaction) => void
}
export type BridgeHandlers = Partial<Handlers>

export function mountBridgeRoutes(
  scope: Context,
  deps: BridgeDeps,
  prepare: (resources: DisposableStack) => BridgeHandlers,
): () => void {
  using pending = new DisposableStack()
  const routes = prepare(pending)
  for (const key of Object.keys(routes) as Array<keyof Handlers>) {
    const handle = routes[key]
    if (!handle) continue
    const stream = key === 'sessionActivityStream' || key === 'clientHooksStream'
    const path = !stream ? BRIDGE_ENDPOINTS[key] : key === 'sessionActivityStream' ? SESSION_ACTIVITIES_STREAM_PATH : CLIENT_HOOKS_STREAM_PATH
    const handler = bridgeTransaction({
      body: stream ? 'event-stream' : requestBodyMode(key),
      handle(tx) {
        if (readSubjectHeader(tx.req.headers[EDIT_TARGET_HEADER]).state === 'invalid') {
          tx.write(400, {
            ok: false,
            code: MODULE_IDENTITY_INVALID,
            message: `请求头 ${EDIT_TARGET_HEADER} 的模块身份形状非法：只接受小写字母或数字开头、小写字母/数字/连字符组成、长度不超过 ${MAX_MODULE_ID_LENGTH} 的模块 id`,
          })
          return
        }
        if (stream) return routes[key]?.(tx)
        try {
          assertBridgeRequest(key, tx.record)
        } catch (error) {
          tx.write(400, { ok: false, code: 'bridge-request-invalid', message: failureReason(error) })
          return
        }
        return handle({ ...tx, module: gateFor(tx, key) })
      },
    }, {
      editDir(req) {
        const subject = readSubjectHeader(req.headers[EDIT_TARGET_HEADER])
        return deps.moduleDirectory?.(subject.state === 'ok' ? subject.id : undefined) ?? ''
      },
    })
    pending.defer(scope.webServer.register({ kind: 'exact', path: SETTINGS_BRIDGE_PREFIX + path, handler }))
  }
  const mounted = pending.move()
  return () => mounted.dispose()
}
