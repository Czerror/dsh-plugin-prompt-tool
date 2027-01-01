import { basename } from 'node:path'
import type { BridgeHandlers } from '../bridge-routes.ts'
import { z } from 'zod'
import { readModuleFacts } from '../../host/module-params.ts'
import { failureReason, ModuleWriteError } from '../../host/module-write.ts'
import type { BridgeRuntime } from '../bridge-runtime.ts'

const request = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('status') }),
  z.strictObject({ action: z.enum(['enable', 'disable']), expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) }),
])

export function memoryKnowledgeRoutes(runtime: Pick<BridgeRuntime, 'deps'>) {
  return {
    memoryKnowledge: async tx => {
      const parsed = request.safeParse(tx.record)
      if (!parsed.success) {
        tx.write(400, { ok: false, code: 'bridge-request-invalid', message: '请检查模块、操作和版本' })
        return
      }
      const input = parsed.data
      const dir = tx.module.authorize()
      if (!dir) return
      try {
        const owner = runtime.deps.knowledge?.()
        if (!owner) throw new Error('模块记忆服务不可用')
        const snapshot = () => {
          if (tx.module.directory() !== dir || runtime.deps.knowledge?.() !== owner) {
            throw new Error('模块或记忆服务已变化，请刷新')
          }
          if (!readModuleFacts(dir).effectiveModules?.includes('module-data')) {
            throw new ModuleWriteError('当前模块未启用模块数据读写', 403, 'memory-knowledge-failed')
          }
          return owner.settings(dir)
        }
        const initial = snapshot()
        if (input.action === 'status') {
          tx.write(200, { ok: true, value: initial.view })
          return
        }
        const verify = ({ view } = snapshot()) => {
          if (view.revision !== input.expectedRevision) throw new Error('模块或记忆状态已变化，请刷新')
        }
        verify(initial)
        const signal = new AbortController().signal
        await owner.manage(dir, { moduleId: basename(dir), action: input.action, expectedRevision: initial.bindingRevision }, '', signal, verify)
        tx.write(200, { ok: true, value: snapshot().view })
      } catch (error) {
        tx.write(error instanceof ModuleWriteError ? error.status : 409, { ok: false, code: 'memory-knowledge-failed', message: failureReason(error) })
      }
    },
  } satisfies BridgeHandlers
}
