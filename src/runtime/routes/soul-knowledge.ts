import type { BridgeHandlers } from '../bridge-routes.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { z } from 'zod'
import { readModuleFacts } from '../../host/module-params.ts'
import { failureReason, ModuleWriteError } from '../../host/module-write.ts'
import type { BridgeRuntime } from '../bridge-runtime.ts'

const subject = z.strictObject({ expectedModuleId: z.string().min(1), sessionId: z.string().min(1).max(256) })
const request = z.discriminatedUnion('action', [
  subject.extend({ action: z.literal('status') }),
  subject.extend({ action: z.enum(['enable', 'disable']), expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) }),
])

type Runtime = Pick<BridgeRuntime, 'deps' | 'scope'>

function recordingSession(runtime: Runtime, dir: string, moduleId: string, sessionId: string) {
  const owner = runtime.deps.knowledge?.()
  const live = () => {
    const session = (runtime.scope.get('sessions') as { get(id: string): Agent['session'] | undefined } | undefined)?.get(sessionId)
    return session?.id === sessionId && session.header.origin !== 'subagent' && !session.header.delegationDepth ? session : undefined
  }
  const session = live()
  if (!owner || !session) {
    throw new ModuleWriteError('请在已打开的主会话中操作', 403, 'memory-main-session-required')
  }
  const verify = () => {
    if (live() !== session || runtime.deps.moduleDirectory?.(moduleId) !== dir || runtime.deps.knowledge?.() !== owner) {
      throw new ModuleWriteError('会话或模块已变化，请刷新', 409, 'soul-knowledge-failed')
    }
  }
  verify()
  return { owner, verify }
}

export async function enableWithRecording(runtime: Runtime, dir: string, moduleId: string, sessionId: string | undefined, enable: () => string[]) {
  if (!readModuleFacts(dir).effectiveModules?.includes('soul-ledger')) return enable()
  const state = runtime.deps.knowledge?.()?.bindingState(dir)
  if (!state || state === 'unavailable') throw new ModuleWriteError('记忆服务不可用，请稍后重试', 409, 'soul-knowledge-failed')
  if (state === 'bound') return enable()
  if (!sessionId) throw new ModuleWriteError('请在主会话启用模块', 400, 'memory-main-session-required')
  const { owner, verify } = recordingSession(runtime, dir, moduleId, sessionId)
  const { bindingRevision } = owner.settings(dir, sessionId)
  let enabled: string[] | undefined
  await owner.manage(dir, { moduleId, action: 'enable', expectedRevision: bindingRevision }, sessionId, new AbortController().signal, verify, () => { enabled = enable() })
  if (!enabled) throw new Error('未能启用模块')
  return enabled
}

export function soulKnowledgeRoutes(runtime: Runtime) {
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
      if (!readModuleFacts(dir).effectiveModules?.includes('soul-ledger')) {
        tx.write(403, { ok: false, message: '当前模块未启用记忆账本' })
        return
      }
      try {
        const { owner, verify: checkSession } = recordingSession(runtime, dir, moduleId, sessionId)
        const snapshot = () => {
          checkSession()
          return owner.settings(dir, sessionId)
        }
        const initial = snapshot()
        if (input.action === 'status') {
          tx.write(200, { ok: true, value: initial.view })
          return
        }
        if (!initial.view.initialized) throw new Error('请先启用模块')
        const verify = ({ view } = snapshot()) => {
          if (view.revision !== input.expectedRevision) throw new Error('会话、模块或共享记忆状态已变化，请刷新')
        }
        verify(initial)
        const signal = new AbortController().signal
        await owner.manage(dir, { moduleId, action: input.action, expectedRevision: initial.bindingRevision }, sessionId, signal, verify)
        tx.write(200, { ok: true, value: snapshot().view })
      } catch (error) {
        tx.write(error instanceof ModuleWriteError ? error.status : 409, { ok: false, code: 'soul-knowledge-failed', message: failureReason(error) })
      }
    },
  } satisfies BridgeHandlers
}
