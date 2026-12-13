import { failureReason } from '../../host/module-write.ts'
import { invalidateModelCatalog, listAdvertisedModels, refreshModelReasoning } from '../models.ts'
import { readGlobalLayerSettingsSafe } from '../../host/config-store.ts'
import { userModulesDir } from '../../host/module-dirs.ts'
import { BRIDGE_ENDPOINTS, type BridgeBootstrapExtras, type BridgeSessionExtras } from '../../shared/bridge-contract.ts'
import { writeLayerSettingsError } from '../module-subject-gate.ts'
import {
  declarationsOf,
  declaresAny,
  instructionOwner,
  mergeInstructionCards,
  readSessionIdField,
  resolveInstructionScope,
  type BridgeRuntime,
} from '../bridge-runtime.ts'

type MetaRuntime = Pick<BridgeRuntime,
  'scope' | 'register' | 'gate' | 'descriptor' | 'loadEngineMeta' | 'collectDescribeExtras' | 'readParamOverrides' | 'variableView'>

export function registerMeta(runtime: MetaRuntime): Array<() => void> {
  return [
    runtime.register(BRIDGE_ENDPOINTS.bootstrap, { handle: async (tx) => {
      const dir = runtime.gate(tx, 'bootstrap').inspect()
      if (dir === undefined) return
      const { descriptor, entries } = runtime.descriptor.read()
      if (descriptor === undefined) {
        tx.write(404, { ok: false, code: 'settings-not-exposed', message: 'prompt-tool settings namespace is not registered' })
        return
      }
      const session = readSessionIdField(tx.record)
      if (!session.ok) {
        tx.write(400, { ok: false, code: 'settings-rejected', message: session.message })
        return
      }
      try {
        const deployment = readGlobalLayerSettingsSafe(userModulesDir())
        const meta = await runtime.loadEngineMeta(deployment)
        const extras = await runtime.collectDescribeExtras(dir, entries, deployment)
        const scope = await resolveInstructionScope(runtime.scope, session.sessionId)
        const variables = dir.length > 0 && declaresAny(declarationsOf(dir), ['variables', 'variablesEnabled'])
          ? runtime.variableView(dir)
          : undefined
        tx.write(200, {
          ok: true,
          value: runtime.descriptor.forTarget(descriptor, dir),
          meta: { meta },
          overrides: { overrides: dir.length > 0 ? runtime.readParamOverrides(dir) : {} },
          globalParams: deployment.params,
          ...(variables === undefined ? {} : { variables }),
          promptConfigs: { promptConfigs: mergeInstructionCards(scope.files) },
          instructions: { context: scope.context, files: scope.files, owner: instructionOwner() },
          ...extras,
        } satisfies { ok: true; value: unknown } & BridgeBootstrapExtras & BridgeSessionExtras)
      } catch (error) {
        if (writeLayerSettingsError(tx.write, error)) return
        const message = failureReason(error)
        tx.write(500, { ok: false, code: 'bootstrap-failed', message })
      }
    } }),
    runtime.register(BRIDGE_ENDPOINTS.meta, { body: 'none', handle: async (tx) => {
      try {
        const meta = await runtime.loadEngineMeta()
        tx.write(200, { ok: true, value: { meta } })
      } catch (error) {
        tx.write(503, { ok: false, code: 'meta-unavailable', message: String(error) })
      }
    } }),
    runtime.register(BRIDGE_ENDPOINTS.describe, { body: 'none', handle: async (tx) => {
      const dir = runtime.gate(tx, 'describe').inspect()
      if (dir === undefined) return
      const { descriptor, entries } = runtime.descriptor.read()
      if (descriptor === undefined) {
        tx.write(404, { ok: false, code: 'settings-not-exposed', message: 'prompt-tool settings namespace is not registered' })
        return
      }
      try {
        tx.write(200, { ok: true, value: runtime.descriptor.forTarget(descriptor, dir), ...await runtime.collectDescribeExtras(dir, entries) } satisfies { ok: true; value: unknown } & BridgeSessionExtras)
      } catch (error) {
        if (!writeLayerSettingsError(tx.write, error)) throw error
      }
    } }),
    runtime.register(BRIDGE_ENDPOINTS.models, { handle: async (tx) => {
      const record = tx.record as { refresh?: unknown }
      if (record.refresh === true) invalidateModelCatalog(runtime.scope)
      const modelCatalog = await listAdvertisedModels(runtime.scope)
      tx.write(200, { ok: true, value: { modelCatalog } })
    } }),
    runtime.register(BRIDGE_ENDPOINTS.modelReasoning, { handle: async (tx) => {
      const { provider, model } = tx.record as { provider?: unknown; model?: unknown }
      if (typeof provider !== 'string' || provider.length === 0 || typeof model !== 'string' || model.length === 0) {
        tx.write(400, { ok: false, code: 'reasoning-invalid-shape', message: 'provider and model must be non-empty strings' })
        return
      }
      const reasoning = await refreshModelReasoning(runtime.scope, provider, model) ?? { known: false, efforts: [] }
      tx.write(200, { ok: true, value: { reasoning } })
    } }),
  ]
}
