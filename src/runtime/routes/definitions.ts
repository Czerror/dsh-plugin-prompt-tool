import { basename } from 'node:path'
import { legacyToolRows } from '../../host/module-capability-compat.ts'
import { ruleValueRevision, withModuleDefinition } from '../../host/module-slices.ts'
import { loadModuleSpec } from '../../host/module-spec.ts'
import { failureReason, ModuleWriteError } from '../../host/module-write.ts'
import { createModuleCapability, readModuleCapabilities, removeModuleCapability, replaceModuleCapabilities } from '../../host/module-capabilities.ts'
import { validateCustomTools } from '../../host/custom-tools.ts'
import { BRIDGE_ENDPOINTS } from '../../shared/bridge-contract.ts'
import { moduleCapability } from '../../shared/capabilities/module-configuration.ts'
import { published } from '../../shared/publication.ts'
import { writeLayerSettingsError } from '../module-subject-gate.ts'
import type { BridgeRuntime } from '../bridge-runtime.ts'

function toolsSnapshot(value: unknown) {
  const customTools: unknown[] = Array.isArray(value) ? value : []
  return { customTools, revision: ruleValueRevision(customTools) }
}

function declaredCapabilityIds(dir: string): string[] {
  const spec = loadModuleSpec(dir)
  return (Array.isArray(spec.modules) ? spec.modules : [])
    .filter((id): id is string => typeof id === 'string' && moduleCapability(id) !== undefined)
}

type DefinitionsRuntime = Pick<BridgeRuntime,
  'deps' | 'register' | 'gate' | 'capabilityQueue' | 'finishModuleChange' | 'runOverridesChange' | 'schedulePublication'>

export function registerDefinitions(runtime: DefinitionsRuntime): Array<() => void> {
  return [
    runtime.register(BRIDGE_ENDPOINTS.customTools, { handle: async (tx) => {
      const record = tx.record
      const writing = record.customTools !== undefined || record.refreshOnly === true
      const dir = runtime.gate(tx, 'customTools').inspect(writing)
      if (dir === undefined) return
      if (record.refreshOnly === true) {
        if (record.customTools !== undefined) {
          tx.write(400, { ok: false, code: 'custom-tools-invalid', message: 'refreshOnly 不能与 customTools 写入混用' })
          return
        }
        if (runtime.gate(tx, 'customTools').authorize() === undefined) return
        let snapshot: ReturnType<typeof toolsSnapshot>
        try {
          snapshot = toolsSnapshot(loadModuleSpec(dir).customTools)
        } catch (error) {
          if (writeLayerSettingsError(tx.write, error)) return
          tx.write(409, { ok: false, code: 'custom-tools-unavailable', message: '自定义工具读取失败，未触发运行发布' })
          return
        }
        const publication = await runtime.runOverridesChange(basename(dir))
        tx.write(200, { ok: true, value: { ...snapshot, ...publication } })
        return
      }
      if (record.customTools === undefined) {
        try {
          tx.write(200, { ok: true, value: toolsSnapshot(loadModuleSpec(dir).customTools) })
        } catch (error) {
          if (writeLayerSettingsError(tx.write, error)) return
          tx.write(409, { ok: false, code: 'custom-tools-unavailable', message: '自定义工具读取失败，原文件保持不变' })
        }
        return
      }
      try {
        const customTools = record.customTools
        if (!Array.isArray(customTools)) {
          tx.write(400, { ok: false, code: 'custom-tools-invalid', message: 'customTools 必须是数组' })
          return
        }
        const errors = validateCustomTools(customTools)
        if (errors.length > 0) {
          tx.write(400, { ok: false, code: 'custom-tools-invalid', message: errors.join('; ') })
          return
        }
        if (runtime.gate(tx, 'customTools').authorize() === undefined) return
        withModuleDefinition(dir, (doc, source) => {
          if (record.expectedRevision === undefined ? source.customTools !== undefined
            : record.expectedRevision !== ruleValueRevision(source.customTools ?? [])) {
            throw new ModuleWriteError('自定义工具已变化，请重新读取', 409, 'custom-tools-conflict')
          }
          if (customTools.length === 0) doc.deleteIn(['customTools'])
          else doc.setIn(['customTools'], customTools)
          const modules = legacyToolRows(source, customTools)
          if (modules) doc.set('modules', modules)
        }, { owns: ['customTools', 'modules'] })
        const publication = await runtime.schedulePublication(basename(dir))
        tx.write(200, { ok: true, value: { ...toolsSnapshot(customTools), ...publication } })
      } catch (error) {
        if (error instanceof ModuleWriteError && error.persisted) {
          tx.write(200, { ok: true, value: { ...toolsSnapshot(record.customTools), ...published(error.message) } })
          return
        }
        const message = failureReason(error)
        tx.write(error instanceof ModuleWriteError ? error.status : 409, {
          ok: false,
          code: error instanceof ModuleWriteError ? error.code : 'custom-tools-rejected',
          message: `自定义工具保存失败：${message}`,
        })
      }
    } }),
    runtime.register(BRIDGE_ENDPOINTS.moduleCapability, { handle: async (tx) => {
      const body = tx.record
      const action = body.action
      const gate = runtime.gate(tx, 'moduleCapability')
      const writing = action !== undefined || body.refreshOnly === true
      const dir = gate.inspect(writing)
      if (dir === undefined) return
      if (action === undefined || action === 'replace') {
        const moduleId = basename(dir)
        await runtime.capabilityQueue.run(async () => {
          if (writing && gate.authorize() === undefined) return
          try {
            const expected = body.expectedRevision as string | undefined
            const declaration = action === 'replace'
              ? replaceModuleCapabilities(dir, body.capabilities, body.expectedRevision as string)
              : readModuleCapabilities(dir, expected)
            const changed = action === 'replace' && declaration.revision !== expected
            const publication = changed || body.refreshOnly === true
              ? await runtime.finishModuleChange(() => runtime.deps.capabilityChanged?.(moduleId, declaration.revision))
              : {}
            const snapshot = { ...declaration, status: runtime.deps.capabilityStatus?.(moduleId) ?? [] }
            const capabilityIds = declaration.modules.filter(id => moduleCapability(id) !== undefined)
            tx.write(200, { ok: true, value: { changed, capabilityIds, snapshot, ...publication } })
          } catch (error) {
            if (error instanceof ModuleWriteError && error.persisted) {
              tx.write(200, { ok: true, value: { changed: true, capabilityIds: [], ...published(error.message) } })
              return
            }
            if (writeLayerSettingsError(tx.write, error)) return
            tx.write(400, { ok: false, code: 'engine-capability-invalid', message: failureReason(error) })
          }
        })
        return
      }
      const id = body.capabilityId
      if ((action !== 'create' && action !== 'remove') || typeof id !== 'string' || id.trim().length === 0 || id.length > 128) {
        tx.write(400, { ok: false, code: 'engine-capability-invalid', message: '能力请求格式无效' })
        return
      }
      const run = runtime.capabilityQueue.run(async () => {
        if (gate.authorize() === undefined) return
        try {
          const result = action === 'remove'
            ? removeModuleCapability(dir, id.trim())
            : createModuleCapability(dir, { action, capabilityId: id.trim() })
          const publication = result.changed
            ? await runtime.schedulePublication(basename(dir), 'capability')
            : published()
          tx.write(200, { ok: true, value: { ...result, ...publication } })
        } catch (error) {
          if (error instanceof ModuleWriteError && error.persisted) {
            let capabilityIds: string[] = [id]
            try { capabilityIds = declaredCapabilityIds(dir) } catch {}
            tx.write(200, { ok: true, value: { changed: true, capabilityIds, ...published(error.message) } })
            return
          }
          const message = failureReason(error)
          tx.write(409, { ok: false, code: 'engine-capability-rejected', message: `引擎能力变更失败：${message}` })
        }
      })
      await run
    } }),
  ]
}
