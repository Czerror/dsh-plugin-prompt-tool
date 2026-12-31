import { basename } from 'node:path'
import { getEngineMeta } from '../../engine/schema.ts'
import { loadPromptTemplates, loadToolTemplates } from '../../host/templates.ts'
import { readGlobalLayerSettingsSafe } from '../../host/config-store.ts'
import { createBuiltinTemplateReader, readModuleCatalog } from '../../host/module-catalog.ts'
import { userModulesDir } from '../../host/module-dirs.ts'
import { effectiveModuleParams, moduleFactsView } from '../../host/module-params.ts'
import { failureReason } from '../../host/module-write.ts'
import type { BridgeBootstrapExtras, BridgeSessionExtras, BridgeResponse, EngineMeta } from '../../shared/bridge-contract.ts'
import { ENGINE_EDITOR_GROUP_MAP } from '../../shared/capabilities/module-configuration.ts'
import { readSessionIdField } from '../bridge-request-shape.ts'
import type { BridgeHandlers } from '../bridge-routes.ts'
import type { BridgeDeps, BridgeRuntime } from '../bridge-runtime.ts'
import { invalidateModelCatalog, peekModelCatalog, readModelCatalog, refreshModelReasoning } from '../models.ts'
import { writeLayerSettingsError } from '../module-subject-gate.ts'
import { readInstructions } from './instructions.ts'
import { localOverrides } from './params.ts'

type MetaRuntime = Pick<BridgeRuntime, 'scope' | 'deps' | 'variableView'>

function readWorkbench(deps: BridgeDeps, builtinTemplates: ReturnType<typeof createBuiltinTemplateReader>, directory?: string) {
  const root = userModulesDir()
  const deployment = readGlobalLayerSettingsSafe(root)
  const { modules, active } = readModuleCatalog(root, deployment, directory)
  const meta: EngineMeta = { ...getEngineMeta(), editorGroups: ENGINE_EDITOR_GROUP_MAP, modules, builtinTemplates: builtinTemplates() }
  if (deployment.error !== undefined) {
    meta.moduleWarnings = [`全局层 layerSettings 解析失败，已按「无全局层」继续（指令文件的共享参数暂不可用）：${deployment.error}`]
  }
  const failures = deps.publicationFailures?.()
  if (failures?.length) meta.publicationFailures = failures
  return { meta, active, globalParams: deployment.params }
}

function sessionExtras({ deps, scope }: MetaRuntime, active: ReturnType<typeof readWorkbench>['active']): BridgeSessionExtras {
  const detection = deps.models()
  const result: BridgeSessionExtras = {
    modelsAvailable: detection.available,
    providers: detection.providers,
    modelsError: detection.error,
    modelCatalog: peekModelCatalog(scope),
  }
  try {
    const selection = deps.defaultModel?.()
    if (selection) {
      const { provider, model, reasoningEffort } = selection
      if (provider || model || reasoningEffort) {
        result.hostDefaultModel = {
          ...(provider ? { provider } : {}),
          ...(model ? { model } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
        }
      }
    }
  } catch (error) {
    deps.warn?.(`读取默认模型失败：${failureReason(error)}`)
  }
  if (active) {
    const { params, facts, declaredKeys } = active
    if (facts.effectiveModules?.length || ['params', 'layerSettings', 'moduleConfigs', 'capabilities'].some(key => declaredKeys.includes(key))) {
      result.moduleParams = effectiveModuleParams(params, facts)
    }
    result.moduleFacts = moduleFactsView(facts)
  }
  return result
}

export function metaRoutes(runtime: MetaRuntime) {
  const builtinTemplates = createBuiltinTemplateReader()
  return {
    bootstrap: async (tx) => {
      const dir = tx.module.inspect()
      if (dir === undefined) return
      const session = readSessionIdField(tx.record)
      if (!session.ok) {
        tx.write(400, { ok: false, code: 'settings-rejected', message: session.message })
        return
      }
      let snapshot
      try {
        snapshot = await readInstructions(runtime.scope, session.sessionId)
      } catch (error) {
        tx.write(500, { ok: false, code: 'instructions-unavailable', message: failureReason(error) })
        return
      }
      try {
        const { meta, active, globalParams } = readWorkbench(runtime.deps, builtinTemplates, dir)
        const extras = sessionExtras(runtime, active)
        const variables = active && ['variables', 'variablesEnabled', 'variableGroup'].some(key => active.declaredKeys.includes(key))
          ? runtime.variableView(dir)
          : undefined
        tx.write(200, {
          ok: true,
          value: dir ? { moduleId: basename(dir) } : {},
          meta: { meta },
          overrides: { overrides: localOverrides(active?.spec.params) },
          globalParams,
          ...(variables === undefined ? {} : { variables }),
          promptConfigs: { promptConfigs: snapshot.promptConfigs },
          instructions: snapshot.instructions,
          ...extras,
        } satisfies { ok: true; value: unknown } & BridgeBootstrapExtras & BridgeSessionExtras)
      } catch (error) {
        if (writeLayerSettingsError(tx.write, error)) return
        const message = failureReason(error)
        tx.write(500, { ok: false, code: 'bootstrap-failed', message })
      }
    },
    meta: (tx) => {
      try {
        const { meta } = readWorkbench(runtime.deps, builtinTemplates)
        tx.write(200, { ok: true, value: { meta } })
      } catch (error) {
        tx.write(503, { ok: false, code: 'meta-unavailable', message: failureReason(error) })
      }
    },
    templates: (tx) => {
      try {
        const templates = loadPromptTemplates()
        const toolTemplates = loadToolTemplates()
        tx.write(200, { ok: true, value: { templates, toolTemplates } } satisfies BridgeResponse<'templates'>)
      } catch (error) {
        tx.write(500, { ok: false, code: 'templates-unavailable', message: failureReason(error) })
      }
    },
    models: async (tx) => {
      if (tx.record.refresh === true) invalidateModelCatalog(runtime.scope)
      tx.write(200, { ok: true, value: await readModelCatalog(runtime.scope) })
    },
    modelReasoning: async (tx) => {
      const { provider, model } = tx.record
      if (typeof provider !== 'string' || provider.length === 0 || typeof model !== 'string' || model.length === 0) {
        tx.write(400, { ok: false, code: 'reasoning-invalid-shape', message: 'provider and model must be non-empty strings' })
        return
      }
      const reasoning = await refreshModelReasoning(runtime.scope, provider, model) ?? { known: false, efforts: [] }
      tx.write(200, { ok: true, value: { reasoning } })
    },
  } satisfies BridgeHandlers
}
