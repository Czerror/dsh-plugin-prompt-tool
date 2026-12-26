import type { BridgeHandlers } from '../bridge-routes.ts'
import { basename, dirname } from 'node:path'
import { PARAM_KEYS } from '../../config.ts'
import { readGlobalLayerSettingsSafe, writeGlobalLayerSettings } from '../../host/config-store.ts'
import { readModuleView } from '../../host/module-catalog.ts'
import { effectiveModuleParams } from '../../host/module-params.ts'
import { userModulesDir } from '../../host/module-dirs.ts'
import { loadModuleDefinition } from '../../host/module-slices.ts'
import { failureReason, ModuleWriteError, record as isRecord } from '../../host/module-write.ts'
import { saveModuleParams } from '../../host/write-module.ts'
import { validateEngineParamValues } from '../../shared/capabilities/setting-definitions.ts'
import type { ModuleVariableRevisions } from '../../shared/module-variables.ts'
import { published } from '../../shared/publication.ts'
import { writeLayerSettingsError } from '../module-subject-gate.ts'
import type { BridgeRuntime } from '../bridge-runtime.ts'

type ParamsRuntime = Pick<BridgeRuntime,
  'runOverridesChange' | 'schedulePublication' | 'variableView' | 'saveVariables' | 'refreshVariables'>

export function localOverrides(params: Record<string, unknown> = {}) {
  return Object.fromEntries(Object.entries(params).filter(([key]) => key !== 'promptConfigs' && PARAM_KEYS.has(key)))
}

function readParameters(dir: string) {
  const deployment = readGlobalLayerSettingsSafe(userModulesDir())
  if (!dir) return { overrides: deployment.params }
  const { spec, params, facts } = readModuleView(dir, deployment)
  const effective = Object.fromEntries(Object.entries(effectiveModuleParams(params, facts)).filter(([key]) => PARAM_KEYS.has(key)))
  return { overrides: localOverrides(spec.params), effective }
}

export function paramsRoutes(runtime: ParamsRuntime) {
  return {
    paramOverrides: async (tx) => {
      const record = tx.record
      const dir = tx.module.inspect(record.overrides !== undefined)
      if (dir === undefined) return
      const global = dir.length === 0
      const moduleRoot = dirname(dir)
      const templateName = basename(dir)
      if (record.rebuild !== undefined && typeof record.rebuild !== 'boolean') {
        tx.write(400, { ok: false, code: 'overrides-invalid-shape', message: 'rebuild must be a boolean' })
        return
      }
      if (record.promptConfigs !== undefined) {
        tx.write(410, { ok: false, code: 'rules-route-retired', message: '提示词配置已统一为 rules，请使用带版本的 /rules 事务编辑。' })
        return
      }
      if (record.refreshOnly === true) {
        if (record.overrides !== undefined || record.rebuild !== undefined) {
          tx.write(400, { ok: false, code: 'overrides-invalid-shape', message: 'refreshOnly 不能与参数写入混用' })
          return
        }
        if (!global && tx.module.authorize() === undefined) return
        const publication = await runtime.runOverridesChange(global ? undefined : basename(dir))
        const { overrides } = readParameters(dir)
        tx.write(200, { ok: true, value: { overrides, ...publication } })
        return
      }
      if (record.overrides === undefined) {
        if (record.rebuild !== undefined) {
          tx.write(400, { ok: false, code: 'overrides-invalid-shape', message: 'rebuild requires overrides or promptConfigs' })
          return
        }
        tx.write(200, { ok: true, value: readParameters(dir) })
        return
      }
      const rawOverrides = record.overrides
      if (!isRecord(rawOverrides)) {
        tx.write(400, { ok: false, code: 'overrides-invalid-shape', message: 'overrides must be an object' })
        return
      }
      if (!global && tx.module.authorize() === undefined) return
      const unknownKeys = Object.keys(rawOverrides).filter((key) => key === 'promptConfigs' || !PARAM_KEYS.has(key))
      if (unknownKeys.length > 0) {
        tx.write(400, {
          ok: false,
          code: 'overrides-unknown-key',
          message: `未知引擎参数键：${unknownKeys.join(', ')}`,
        })
        return
      }
      const valueErrors = validateEngineParamValues(rawOverrides)
      if (valueErrors.length > 0) {
        tx.write(400, {
          ok: false,
          code: 'overrides-invalid-value',
          message: valueErrors.map((item) => item.message).join('; '),
        })
        return
      }
      try {
        if (global) writeGlobalLayerSettings(userModulesDir(), rawOverrides)
        else saveModuleParams(moduleRoot, templateName, rawOverrides)
        const publication = record.rebuild === false
          ? published()
          : await runtime.schedulePublication(global ? undefined : basename(dir))
        tx.write(200, {
          ok: true,
          value: { overrides: record.overrides, ...publication },
        })
      } catch (error) {
        if (error instanceof ModuleWriteError && error.persisted) {
          tx.write(200, { ok: true, value: { overrides: record.overrides, ...published(error.message) } })
          return
        }
        if (writeLayerSettingsError(tx.write, error)) return
        const message = failureReason(error)
        tx.write(500, { ok: false, code: 'overrides-write-failed', message })
      }
    },
    moduleVariables: async (tx) => {
      const record = tx.record
      const dir = tx.module.inspect(
        record.refreshOnly === true || record.variables !== undefined || record.enabled !== undefined || record.variableGroup !== undefined,
        { declaration: record.scope === 'global' ? false : undefined },
      )
      if (dir === undefined) return
      if (record.scope !== 'global' && record.scope !== 'module') {
        tx.write(400, { ok: false, code: 'module-variables-invalid', message: '变量请求必须声明 global/module 范围' })
        return
      }
      if (record.refreshOnly !== undefined && (typeof record.refreshOnly !== 'boolean'
        || (record.refreshOnly === true && (record.variables !== undefined || record.enabled !== undefined || record.variableGroup !== undefined || record.expectedRevisions !== undefined)))) {
        tx.write(400, { ok: false, code: 'module-variables-invalid', message: 'refreshOnly 不能与变量写入混用' })
        return
      }
      try {
        if (record.refreshOnly === true) {
          if (tx.module.authorize() === undefined) return
          if (typeof record.expectedModuleId !== 'string') throw new ModuleWriteError('刷新变量必须提供 expectedModuleId')
          tx.write(200, { ok: true, value: await runtime.refreshVariables(dir) })
          return
        }
        if (record.variables === undefined && record.enabled === undefined && record.variableGroup === undefined) {
          if (record.expectedRevisions !== undefined) throw new ModuleWriteError('读取变量不接受写入版本')
          tx.write(200, { ok: true, value: runtime.variableView(dir) })
          return
        }
        if (tx.module.authorize() === undefined) return
        if (typeof record.expectedModuleId !== 'string') throw new ModuleWriteError('保存变量必须提供 expectedModuleId')
        const expected = record.expectedRevisions
        const creating = record.scope === 'module' && (expected === undefined || isRecord(expected) && expected.module === null)
        if (!creating && !isRecord(expected)) throw new ModuleWriteError('保存变量或开关必须提供对应 expectedRevisions')
        const expectedRevisions: Partial<ModuleVariableRevisions> = { ...expected as Partial<ModuleVariableRevisions> }
        if (creating) {
          const definition = loadModuleDefinition(dir)
          if (Object.hasOwn(definition.source, 'variables') || Object.hasOwn(definition.source, 'variablesEnabled') || definition.variableGroup !== undefined) {
            throw new ModuleWriteError('模块变量已变化，请重新读取', 409, 'module-variables-conflict')
          }
          expectedRevisions.module = definition.revisions.variables
          if ((record.enabled !== undefined || record.variableGroup !== undefined) && expectedRevisions.settings === undefined) expectedRevisions.settings = definition.revisions.settings
        }
        const committed = await runtime.saveVariables(dir, {
          scope: record.scope as 'global' | 'module', expectedRevisions,
          ...(record.variables === undefined ? {} : { values: record.variables as Record<string, string> }),
          ...(record.enabled === undefined ? {} : { enabled: record.enabled as boolean }),
          ...(record.variableGroup === undefined ? {} : { variableGroup: record.variableGroup as string | null }),
        })
        tx.write(200, { ok: true, value: committed })
      } catch (error) {
        if (error instanceof ModuleWriteError && error.persisted) {
          tx.write(200, { ok: true, value: { ...runtime.variableView(dir), ...published(error.message) } })
          return
        }
        const message = failureReason(error)
        tx.write(error instanceof ModuleWriteError ? error.status : 409, { ok: false, code: error instanceof ModuleWriteError ? error.code : 'module-variables-rejected', message: `变量读取或保存失败：${message}` })
      }
    },
  } satisfies BridgeHandlers
}
