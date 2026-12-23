import type { Agent } from '@deepseek-ai/dsh-agent'
import { lastContextActivationDiagnostics } from '../../engine/context-activation.ts'
import type { DiscoveryRegistry } from '../../engine/discovery.ts'
import { DISCOVERY_SERVICE } from '../../engine/service-names.ts'
import { readModuleConfigOrder } from '../../host/module-config-order.ts'
import { userModulesDir } from '../../host/module-dirs.ts'
import { redactCredentials } from '../../host/redact-credentials.ts'
import { BRIDGE_ENDPOINTS, type BridgeValueMap } from '../../shared/bridge-contract.ts'
import { visibleTools } from '../capabilities/official-provider.ts'
import { emptyRuleDiagnostics } from '../rule-diagnostics.ts'
import { readSessionIdField, type BridgeRuntime } from '../bridge-runtime.ts'

type DiagnosticsRuntime = Pick<BridgeRuntime, 'agentScope' | 'registerAgentRoute' | 'deps'>

function isSessionId(value: unknown): value is Agent['id'] {
  const session = readSessionIdField({ sessionId: value })
  return session.ok && session.sessionId !== undefined && session.sessionId === value
}

function toolCatalog(scope: BridgeRuntime['agentScope'], sessionId: Agent['id']): BridgeValueMap['toolCatalog'] {
  const agent = scope.agents.get(sessionId)
  const snapshot = agent?.session.id === sessionId ? visibleTools(scope.tools, agent) : undefined
  const tools: BridgeValueMap['toolCatalog']['tools'] = []
  let complete = snapshot?.complete ?? false
  for (const { name, description } of snapshot?.visible ?? []) {
    if (name === 'run_code') continue
    if (tools.length >= 1024) { complete = false; break }
    if (name.length > 256 || redactCredentials(name) !== name) { complete = false; continue }
    const [firstLine = ''] = description.slice(0, 512).split(/[\r\n]/, 1)
    const summary = redactCredentials(firstLine.trim()).slice(0, 160)
    tools.push(summary ? { name, description: summary } : { name })
  }
  const discovery: DiscoveryRegistry | undefined = scope.get(DISCOVERY_SERVICE)
  const unlockTool = discovery?.get(agent, 'tools')?.unlock?.tool
  return unlockTool && tools.some(tool => tool.name === unlockTool) ? { complete, tools, unlockTool } : { complete, tools }
}

export function registerDiagnostics(runtime: DiagnosticsRuntime): Array<() => void> {
  return [
    runtime.registerAgentRoute(BRIDGE_ENDPOINTS.toolCatalog, { handle: tx => {
      const { sessionId } = tx.record
      if (!isSessionId(sessionId)) {
        tx.write(400, { ok: false, code: 'bridge-request-invalid', message: '请指定有效的会话 ID' })
        return
      }
      let value
      try { value = toolCatalog(runtime.agentScope, sessionId) }
      catch {
        tx.write(503, { ok: false, code: 'tool-catalog-unavailable', message: '当前会话工具目录不可用' })
        return
      }
      tx.write(200, { ok: true, value })
    } }),
    runtime.registerAgentRoute(BRIDGE_ENDPOINTS.contextActivationDiagnostics, { body: 'json', handle: async (tx) => {
      const session = readSessionIdField(tx.record)
      if (!session.ok) {
        tx.write(400, { ok: false, code: 'context-activation-diagnostics-invalid', message: session.message })
        return
      }
      const agent = session.sessionId === undefined ? undefined : runtime.agentScope.agents.get(session.sessionId as never) as { session?: unknown } | undefined
      tx.write(200, { ok: true, value: lastContextActivationDiagnostics(agent?.session) })
    } }),
    runtime.registerAgentRoute(BRIDGE_ENDPOINTS.ruleDiagnostics, { body: 'json', handle: async (tx) => {
      const snapshot = runtime.deps.ruleDiagnostics?.() ?? emptyRuleDiagnostics()
      let configs: ReturnType<typeof readModuleConfigOrder> | undefined
      try { configs = readModuleConfigOrder(userModulesDir()) } catch { configs = undefined }
      tx.write(200, { ok: true, value: { records: snapshot.records, ...(snapshot.dropped > 0 ? { dropped: snapshot.dropped } : {}), ...(configs === undefined ? {} : { configs }) } })
    } }),
  ]
}
