import { lastContextActivationDiagnostics } from '../../../engine/context-activation.mjs'
import { readModuleConfigOrder } from '../../host/module-config-order.ts'
import { userModulesDir } from '../../host/module-dirs.ts'
import { BRIDGE_ENDPOINTS } from '../../shared/bridge-contract.ts'
import { emptyRuleDiagnostics } from '../rule-diagnostics.ts'
import { readSessionIdField, type BridgeRuntime } from '../bridge-runtime.ts'

type DiagnosticsRuntime = Pick<BridgeRuntime, 'agentScope' | 'registerAgentRoute' | 'deps'>

export function registerDiagnostics(runtime: DiagnosticsRuntime): Array<() => void> {
  return [
    runtime.registerAgentRoute(BRIDGE_ENDPOINTS.contextActivationDiagnostics, { body: 'json', handle: async (tx) => {
      const session = readSessionIdField(tx.record)
      if (!session.ok) {
        tx.write(400, { ok: false, code: 'context-activation-diagnostics-invalid', message: session.message })
        return
      }
      const empty = { records: [], truncated: false, step: 0, evaluated: false }
      const agent = session.sessionId === undefined ? undefined : runtime.agentScope.agents.get(session.sessionId as never) as { session?: unknown } | undefined
      const snapshot = agent?.session === undefined ? empty : lastContextActivationDiagnostics(agent.session)
      tx.write(200, {
        ok: true,
        value: {
          records: Array.isArray(snapshot.records) ? snapshot.records.slice(0, 200) : [],
          truncated: snapshot.truncated === true,
          step: typeof snapshot.step === 'number' ? snapshot.step : 0,
          evaluated: snapshot.evaluated === true,
        },
      })
    } }),
    runtime.registerAgentRoute(BRIDGE_ENDPOINTS.ruleDiagnostics, { body: 'json', handle: async (tx) => {
      const snapshot = runtime.deps.ruleDiagnostics?.() ?? emptyRuleDiagnostics()
      let configs: ReturnType<typeof readModuleConfigOrder> | undefined
      try { configs = readModuleConfigOrder(userModulesDir()) } catch { configs = undefined }
      tx.write(200, { ok: true, value: { records: snapshot.records, ...(snapshot.dropped > 0 ? { dropped: snapshot.dropped } : {}), ...(configs === undefined ? {} : { configs }) } })
    } }),
  ]
}
