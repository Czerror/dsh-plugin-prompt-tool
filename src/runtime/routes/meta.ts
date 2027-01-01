import { getRuleEditorMeta } from '../../engine/rule-spec.ts'
import { getEngineMeta } from '../../engine/schema.ts'
import { loadPromptTemplates, loadToolTemplates } from '../../host/templates.ts'
import { readGlobalLayerSettingsSafe } from '../../host/config-store.ts'
import { createBuiltinTemplateReader, readModuleCatalog } from '../../host/module-catalog.ts'
import { userModulesDir } from '../../host/module-dirs.ts'
import { failureReason } from '../../host/module-write.ts'
import type { BridgeResponse, EngineMeta } from '../../shared/bridge-contract.ts'
import { readSessionIdField } from '../bridge-request-shape.ts'
import type { BridgeHandlers } from '../bridge-routes.ts'
import type { BridgeDeps, BridgeRuntime } from '../bridge-runtime.ts'
import { writeLayerSettingsError } from '../module-subject-gate.ts'
import { readInstructions } from './instructions.ts'

type MetaRuntime = Pick<BridgeRuntime, 'scope' | 'deps'>

function readWorkbench(deps: BridgeDeps, builtinTemplates: ReturnType<typeof createBuiltinTemplateReader>) {
  const root = userModulesDir()
  const deployment = readGlobalLayerSettingsSafe(root)
  const modules = readModuleCatalog(root, deployment)
  const meta: EngineMeta = { ...getEngineMeta(), ruleEditor: getRuleEditorMeta(), modules, builtinTemplates: builtinTemplates() }
  if (deployment.error !== undefined) {
    meta.moduleWarnings = [`全局层 layerSettings 解析失败，已按「无全局层」继续（指令文件的共享参数暂不可用）：${deployment.error}`]
  }
  const failures = deps.publicationFailures?.()
  if (failures?.length) meta.publicationFailures = failures
  return { meta, globalParams: deployment.params }
}

export function metaRoutes(runtime: MetaRuntime) {
  const builtinTemplates = createBuiltinTemplateReader()
  return {
    bootstrap: async (tx) => {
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
        const { meta, globalParams } = readWorkbench(runtime.deps, builtinTemplates)
        tx.write(200, { ok: true, value: {}, meta: { meta }, globalParams, instructions: snapshot.instructions } satisfies BridgeResponse<'bootstrap'>)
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
        const templates = loadPromptTemplates().map(({ file, spec }) => ({ file, spec }))
        const toolTemplates = loadToolTemplates().map(({ file, spec }) => ({ file, spec }))
        tx.write(200, { ok: true, value: { templates, toolTemplates } } satisfies BridgeResponse<'templates'>)
      } catch (error) {
        tx.write(500, { ok: false, code: 'templates-unavailable', message: failureReason(error) })
      }
    },
  } satisfies BridgeHandlers
}
