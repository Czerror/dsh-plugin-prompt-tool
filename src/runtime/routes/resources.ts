import { PERSONAL_MODULE_ID } from '../../shared/module-ids.ts'
import { EDIT_TARGET_HEADER, readEditTarget } from '../../shared/bridge-contract.ts'
import { installPersonalRule } from '../../host/module-catalog.ts'
import { resolveModuleDir } from '../../host/module-dirs.ts'
import { ModuleNameError } from '../../host/module-name.ts'
import { composeModule, moduleResources } from '../../host/module-resources.ts'
import { readModuleRules } from '../../host/module-rules.ts'
import { loadModuleDefinition } from '../../host/module-slices.ts'
import { failureReason, ModuleWriteError, record } from '../../host/module-write.ts'
import type { BridgeRuntime } from '../bridge-runtime.ts'
import type { BridgeHandlers } from '../bridge-routes.ts'
import type { BridgeTransaction } from '../bridge-transaction.ts'

function rejected(tx: BridgeTransaction, error: unknown) {
  const typed = error instanceof ModuleWriteError || error instanceof ModuleNameError ? error : undefined
  tx.write(typed?.status ?? 400, { ok: false, code: typed?.code ?? 'resource-invalid', message: failureReason(error) })
}

export function resourceRoutes(runtime: BridgeRuntime) {
  return {
    createPersonalRule: async tx => {
      try {
        const { rule } = tx.record
        if (!record(rule) || typeof rule.id !== 'string') throw new ModuleWriteError('缺少规则定义')
        installPersonalRule(rule, runtime.deps.warn)
        const id = PERSONAL_MODULE_ID
        const snapshot = readModuleRules(resolveModuleDir(id), runtime.ruleEdits)
        tx.write(200, { ok: true, value: { ...snapshot, id, createdRuleId: rule.id, ...await runtime.schedulePublication(id) } })
      } catch (error) { rejected(tx, error) }
    },
    moduleResources: tx => {
      const dir = tx.module.inspect()
      if (!dir) return
      try {
        tx.write(200, { ok: true, value: moduleResources(loadModuleDefinition(dir)) })
      } catch (error) { rejected(tx, error) }
    },
    composeModule: tx => runtime.moduleOrderQueue.run(async () => {
      const id = readEditTarget(tx.req.headers[EDIT_TARGET_HEADER])
      const dir = id ? tx.module.authorize() : undefined
      if (id && dir === undefined) return
      try {
        if (id && !dir) throw new ModuleWriteError('目标模块不存在')
        const result = await composeModule(dir, tx.record, runtime.deps.warn)
        tx.write(200, { ok: true, value: { ...result, ...await runtime.schedulePublication() } })
      } catch (error) { rejected(tx, error) }
    }),
  } satisfies BridgeHandlers
}
