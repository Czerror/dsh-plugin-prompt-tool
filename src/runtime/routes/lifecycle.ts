import type { BridgeHandlers } from '../bridge-routes.ts'
import { basename } from 'node:path'
import { cloneBuiltinModule, duplicateUserModule, openModuleLocation } from '../../host/module-catalog.ts'
import { removeUserModule } from '../../host/module-capabilities.ts'
import { moduleDirExists, userModulesDir } from '../../host/module-dirs.ts'
import { appendModuleConfigOrder, readModuleConfigOrder, readWorkbenchOrder, saveModuleConfigOrder } from '../../host/module-config-order.ts'
import { moveModuleConfig } from '../../host/module-order-move.ts'
import { ModuleNameError, readModuleName, writeModuleName } from '../../host/module-name.ts'
import { failureReason, ModuleWriteError, record as isRecord } from '../../host/module-write.ts'
import { enabledModuleIds, prepareModuleEnable, setModuleEnabled } from '../../host/config-store.ts'
import { assertModuleDirectory } from '../../host/module-install.ts'
import { enableWithRecording } from './soul-knowledge.ts'
import type { ModuleConfigIdentity, ModuleConfigMove } from '../../shared/module-config-order.ts'
import { readEditTarget } from '../../shared/bridge-contract.ts'
import { published, type PublicationFields } from '../../shared/publication.ts'
import { SHA256_HEX_RE } from '../bridge-request-shape.ts'
import type { BridgeRuntime } from '../bridge-runtime.ts'

type LifecycleRuntime = Pick<BridgeRuntime,
  'deps' | 'scope' | 'moduleOrderQueue' | 'ruleEdits' | 'runOverridesChange' | 'refreshModuleList' | 'schedulePublication' | 'writeModuleOrderError'>

export function lifecycleRoutes(runtime: LifecycleRuntime) {
  return {
    moduleDelete: async (tx) => {
      const record = tx.record
      const id = typeof record.id === 'string' ? record.id.trim() : ''
      if (id.length === 0) {
        tx.write(400, { ok: false, code: 'module-delete-rejected', message: '缺少模块 id' })
        return
      }
      const activeDir = tx.module.inspect()
      if (activeDir === undefined) return
      if (record.refreshOnly === true) {
        const publication = await runtime.refreshModuleList()
        tx.write(200, { ok: true, value: { id, ...publication } })
        return
      }
      if (activeDir.length > 0 && basename(activeDir) === id) {
        tx.write(400, { ok: false, code: 'module-in-use', message: `模块「${id}」正在使用中，请先切换其他模块再删除` })
        return
      }
      const result = removeUserModule(id)
      if (!result.ok) {
        tx.write(400, { ok: false, code: 'module-delete-rejected', message: result.message })
        return
      }
      const publication = await runtime.schedulePublication(undefined, 'list')
      if (publication.publicationPending) runtime.deps.warn?.(`删除模块 ${id} 后刷新运行实例失败：${publication.publicationError}`)
      tx.write(200, {
        ok: true,
        value: {
          id,
          ...(result.backupPath === undefined ? {} : { backupPath: result.backupPath }),
          ...publication,
        },
      })
    },
    moduleClone: async (tx) => {
      const record = tx.record
      const id = typeof record.id === 'string' ? record.id.trim() : ''
      if (id.length === 0) {
        tx.write(400, { ok: false, code: 'module-clone-rejected', message: '缺少模块 id' })
        return
      }
      if (record.refreshOnly === true) {
        if (record.autoSuffix !== undefined) {
          tx.write(400, { ok: false, code: 'module-clone-rejected', message: 'refreshOnly 不能与 autoSuffix 混用' })
          return
        }
        const publication = await runtime.refreshModuleList()
        tx.write(200, { ok: true, value: { id, ...publication } })
        return
      }
      const result = cloneBuiltinModule(id, record.autoSuffix === true, undefined, runtime.deps.warn)
      if (!result.ok) {
        tx.write(400, { ok: false, code: 'module-clone-rejected', message: result.message })
        return
      }
      const publication = await runtime.schedulePublication(undefined, 'list')
      tx.write(200, { ok: true, value: { id: result.id, ...publication } })
    },
    moduleDuplicate: async (tx) => {
      const record = tx.record
      const id = typeof record.id === 'string' ? record.id.trim() : ''
      if (id.length === 0) {
        tx.write(400, { ok: false, code: 'module-duplicate-rejected', message: '缺少模块 id' })
        return
      }
      if (record.refreshOnly === true) {
        const publication = await runtime.refreshModuleList()
        tx.write(200, { ok: true, value: { id, ...publication } })
        return
      }
      const result = duplicateUserModule(id, undefined, runtime.deps.warn)
      if (!result.ok) {
        tx.write(400, { ok: false, code: 'module-duplicate-rejected', message: result.message })
        return
      }
      const publication = await runtime.schedulePublication(undefined, 'list')
      tx.write(200, { ok: true, value: { id: result.id, ...publication } })
    },
    moduleOpen: async (tx) => {
      const record = tx.record
      const id = typeof record.id === 'string' ? record.id.trim() : ''
      if (id.length === 0) {
        tx.write(400, { ok: false, code: 'module-open-rejected', message: '缺少模块 id' })
        return
      }
      const result = await openModuleLocation(id)
      if (!result.ok) {
        tx.write(400, { ok: false, code: 'module-open-rejected', message: `${result.message}（${result.path}）` })
        return
      }
      tx.write(200, { ok: true, value: { path: result.path } })
    },
    moduleName: async (tx) => {
      const dir = tx.module.inspect(tx.record.name !== undefined)
      if (dir === undefined) return
      try {
        const record = tx.record

        if (record.refreshOnly === true) {
          if (record.name !== undefined) throw new ModuleNameError('refreshOnly 不能与改名混用')
          if (record.expectedRevision !== undefined || record.expectedModuleId !== undefined) throw new ModuleNameError('refreshOnly 不接受写入版本')
          if (tx.module.authorize() === undefined) return
          const publication = await runtime.runOverridesChange(basename(dir))
          tx.write(200, { ok: true, value: { ...readModuleName(dir), ...publication } })
          return
        }
        if (record.name === undefined) {
          if (record.expectedRevision !== undefined || record.expectedModuleId !== undefined) throw new ModuleNameError('读取名称不接受写入版本')
          tx.write(200, { ok: true, value: readModuleName(dir) })
          return
        }
        if (record.expectedRevision === undefined || record.expectedModuleId === undefined) throw new ModuleNameError('保存名称必须提供 expectedRevision 和 expectedModuleId')
        const value = writeModuleName(dir, record as { name: unknown; expectedRevision: unknown; expectedModuleId: unknown })
        const publication = await runtime.schedulePublication(basename(dir))
        tx.write(200, { ok: true, value: { ...value, ...publication } })
      } catch (error) {
        if (error instanceof ModuleWriteError && error.persisted) {
          tx.write(200, { ok: true, value: { ...readModuleName(dir), ...published(error.message) } })
          return
        }
        const typed = error instanceof ModuleNameError || error instanceof ModuleWriteError ? error : undefined
        tx.write(typed?.status ?? 400, { ok: false, code: typed?.code ?? 'module-name-rejected', message: failureReason(error) })
      }
    },
    moduleEnable: async (tx) => {
      const record = tx.record
      if (record.refreshOnly === true) {
        if (record.id !== undefined || record.enabled !== undefined || record.sessionId !== undefined) {
          tx.write(400, { ok: false, code: 'module-enable-rejected', message: 'refreshOnly 不能与启用写入混用' })
          return
        }
        const run = runtime.moduleOrderQueue.run(async () => {
          const publication = await runtime.runOverridesChange()
          tx.write(200, { ok: true, value: { enabled: enabledModuleIds(userModulesDir()), ...publication } })
        })
        await run
        return
      }
      const id = typeof record.id === 'string' ? record.id.trim() : ''
      if (id.length === 0) {
        tx.write(400, { ok: false, code: 'module-enable-rejected', message: '缺少模块 id' })
        return
      }
      if (typeof record.enabled !== 'boolean') {
        tx.write(400, { ok: false, code: 'module-enable-rejected', message: 'enabled 必须是布尔值' })
        return
      }
      if (record.enabled && !moduleDirExists(userModulesDir(), id)) {
        tx.write(400, { ok: false, code: 'module-enable-rejected', message: `模块 ${id} 不存在` })
        return
      }
      if (record.sessionId !== undefined && (!record.enabled || typeof record.sessionId !== 'string' || !record.sessionId || record.sessionId.length > 256)) {
        tx.write(400, { ok: false, code: 'bridge-request-invalid', message: '只有启用操作可指定有效的会话' })
        return
      }
      const { enabled, sessionId } = record
      const run = runtime.moduleOrderQueue.run(async () => {
        try {
          const root = userModulesDir()
          const ids = enabled ? await enableWithRecording(runtime, assertModuleDirectory(root, id), id, sessionId,
            await prepareModuleEnable(root, id, appendModuleConfigOrder)) : setModuleEnabled(root, id, false)
          const publication = await runtime.schedulePublication()
          tx.write(200, { ok: true, value: { enabled: ids, ...publication } })
        } catch (error) {
          runtime.writeModuleOrderError(tx.write, error)
        }
      })
      await run
    },
    moduleConfigOrder: async (tx) => {
      const body = tx.record
      if (body.refreshOnly === true) {
        if (body.entries !== undefined || body.move !== undefined || body.expectedRevision !== undefined) {
          tx.write(400, { ok: false, code: 'module-config-order-invalid', message: 'refreshOnly 不能与排序写入混用' })
          return
        }
        if (body.moduleId !== undefined && (typeof body.moduleId !== 'string' || readEditTarget(body.moduleId) !== body.moduleId)) {
          tx.write(400, { ok: false, code: 'module-config-order-invalid', message: 'moduleId 形状非法' })
          return
        }
        const moduleId = typeof body.moduleId === 'string' ? body.moduleId : undefined
        const run = runtime.moduleOrderQueue.run(async () => {
          const publication = await runtime.runOverridesChange()
          tx.write(200, { ok: true, value: { ...readModuleConfigOrder(userModulesDir(), moduleId, runtime.ruleEdits), ...publication } })
        })
        await run
        return
      }
      const items = body.move ?? body.entries
      const writing = body.entries !== undefined || body.move !== undefined || body.expectedRevision !== undefined
      if ((body.moduleId !== undefined && (typeof body.moduleId !== 'string' || readEditTarget(body.moduleId) !== body.moduleId))
        || (body.move !== undefined && (body.entries !== undefined || body.moduleId !== undefined || body.refreshOnly !== undefined
          || !Array.isArray(body.move) || body.move.length !== 2))
        || (writing && (typeof body.expectedRevision !== 'string' || !SHA256_HEX_RE.test(body.expectedRevision)
          || !Array.isArray(items)
          || items.some((entry) => !isRecord(entry)
          || Object.keys(entry).some((key) => key !== 'moduleId' && key !== 'configId')
          || typeof entry.moduleId !== 'string' || readEditTarget(entry.moduleId) !== entry.moduleId
          || typeof entry.configId !== 'string' || entry.configId.length === 0 || entry.configId.length > 256)))) {
        tx.write(400, { ok: false, code: 'module-config-order-invalid', message: '排序只接受配置身份列表和读取时的版本' })
        return
      }
      const run = runtime.moduleOrderQueue.run(async () => {
        try {
          const moduleId = body.moduleId as string | undefined
          const root = userModulesDir()
          if (!writing) {
            tx.write(200, { ok: true, value: await readWorkbenchOrder(root, moduleId, runtime.ruleEdits) })
            return
          }
          const move = body.move as ModuleConfigMove | undefined
          const expected = body.expectedRevision as string
          const patch = move && moveModuleConfig(root, expected, move, runtime.ruleEdits)
          const saved = !patch
            ? saveModuleConfigOrder(root, expected, move ? { tiedMove: move } : items as ModuleConfigIdentity[], moduleId)
            : undefined
          let publication: PublicationFields = published()
          for (const id of patch?.changes.map(change => change.moduleId) ?? saved?.changedIds ?? []) {
            publication = await runtime.schedulePublication(id)
            if (publication.publicationPending) break
          }
          const snapshot = patch ?? readModuleConfigOrder(root, moduleId, runtime.ruleEdits, saved?.previous)
          tx.write(200, { ok: true, value: { ...snapshot, ...publication } })
        } catch (error) {
          runtime.writeModuleOrderError(tx.write, error)
        }
      })
      await run
    },
  } satisfies BridgeHandlers
}
