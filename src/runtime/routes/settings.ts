import { failureReason } from '../../host/module-write.ts'
import type { SettingsPathOp } from '@deepseek-ai/dsh-settings'
import { PARAM_KEYS, readModulesEnabled } from '../../config.ts'
import { BRIDGE_ENDPOINTS } from '../../shared/bridge-contract.ts'
import type { BridgeRuntime } from '../bridge-runtime.ts'

type SettingsRuntime = Pick<BridgeRuntime, 'ns' | 'scope' | 'register' | 'gate' | 'descriptor'>

export function registerSettingsDomain(runtime: SettingsRuntime): Array<() => void> {
  return [
    runtime.register(BRIDGE_ENDPOINTS.mutate, { handle: async (tx) => {
      const dir = runtime.gate(tx, 'mutate').inspect()
      if (dir === undefined) return
      const record = tx.record
      if (!Array.isArray(record.ops)) {
        tx.write(400, { ok: false, code: 'settings-rejected', message: 'malformed bridge settings request' })
        return
      }
      const paramOp = record.ops.find((op) => {
        const path = (op as { path?: unknown })?.path
        return Array.isArray(path) && path.length > 0 && typeof path[0] === 'string' && PARAM_KEYS.has(path[0])
      })
      if (paramOp !== undefined) {
        tx.write(400, { ok: false, code: 'settings-rejected', message: '请通过设置页保存引擎参数（/param-overrides）。模块参数写入 rules/_settings.yml，全局参数写入 config.yml。' })
        return
      }
      const expectedRevision = typeof record.expectedRevision === 'number' ? record.expectedRevision : undefined
      try {
        const ops = record.ops as SettingsPathOp[]
        const toggles = ops.filter(op => op.path.length === 1 && op.path[0] === 'modulesEnabled')
        const values = Object.fromEntries(toggles.filter(op => op.op === 'set').map(op => [op.path[0], (op as { value: unknown }).value]))
        if (toggles.length > 0) readModulesEnabled(values)
        await runtime.scope.settings.mutate(runtime.ns, ops, expectedRevision)
      } catch (error) {
        const message = failureReason(error)
        tx.write(409, { ok: false, code: 'settings-rejected', message })
        return
      }
      runtime.descriptor.invalidate()
      const { descriptor } = runtime.descriptor.read()
      if (descriptor === undefined) {
        tx.write(500, { ok: false, code: 'settings-rejected', message: 'prompt-tool settings namespace was disposed after mutate' })
        return
      }
      tx.write(200, { ok: true, value: runtime.descriptor.forTarget(descriptor, dir) })
    } }),
  ]
}
