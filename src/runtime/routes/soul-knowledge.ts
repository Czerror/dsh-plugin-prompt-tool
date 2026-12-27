import type { BridgeHandlers } from '../bridge-routes.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { z } from 'zod'
import { readModuleFacts } from '../../host/module-params.ts'
import { failureReason } from '../../host/module-write.ts'
import type { BridgeRuntime } from '../bridge-runtime.ts'

const subject = z.strictObject({ expectedModuleId: z.string().min(1), sessionId: z.string().min(1).max(256) })
const request = z.discriminatedUnion('action', [
  subject.extend({ action: z.literal('status') }),
  subject.extend({ action: z.enum(['enable', 'disable']), expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) }),
])

export function soulKnowledgeRoutes(runtime: Pick<BridgeRuntime, 'deps' | 'scope'>) {
  return {
    soulKnowledge: async tx => {
      const parsed = request.safeParse(tx.record)
      if (!parsed.success) {
        tx.write(400, { ok: false, code: 'bridge-request-invalid', message: '请检查会话、操作和版本' })
        return
      }
      const input = parsed.data
      const { sessionId, expectedModuleId: moduleId } = input
      const dir = tx.module.authorize()
      if (!dir) return
      const owner = runtime.deps.knowledge?.()
      if (!owner || !readModuleFacts(dir).effectiveModules?.includes('soul-ledger')) {
        tx.write(403, { ok: false, message: '当前模块未启用记忆账本或共享记忆服务不可用' })
        return
      }
      const ctx = runtime.scope
      const live = () => (ctx.get('sessions') as { get(id: string): Agent['session'] | undefined } | undefined)?.get(sessionId)
      const session = live()
      if (!session || session.id !== sessionId || session.header.origin === 'subagent' || (session.header.delegationDepth ?? 0) > 0) {
        tx.write(403, { ok: false, message: '请在已打开的主会话中配置共享记忆' })
        return
      }
      const snapshot = () => {
        if (live() !== session || tx.editDir() !== dir || runtime.deps.knowledge?.() !== owner) throw new Error('会话或模块已变化，请刷新')
        return owner.settings(dir, sessionId)
      }
      try {
        const initial = snapshot()
        if (input.action === 'status') {
          tx.write(200, { ok: true, value: initial.view })
          return
        }
        const verify = ({ view } = snapshot()) => {
          if (view.revision !== input.expectedRevision) throw new Error('会话、模块或共享记忆状态已变化，请刷新')
        }
        verify(initial)
        const signal = new AbortController().signal
        await owner.manage(dir, { moduleId, action: input.action, expectedRevision: initial.bindingRevision }, sessionId, signal, verify)
        tx.write(200, { ok: true, value: snapshot().view })
      } catch (error) {
        tx.write(409, { ok: false, code: 'soul-knowledge-failed', message: failureReason(error) })
      }
    },
  } satisfies BridgeHandlers
}
