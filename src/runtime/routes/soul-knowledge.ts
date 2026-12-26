import type { BridgeHandlers } from '../bridge-routes.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { readModuleFacts } from '../../host/module-params.ts'
import { failureReason } from '../../host/module-write.ts'
import type { BridgeRuntime } from '../bridge-runtime.ts'

const subject = z.strictObject({ expectedModuleId: z.string().min(1), sessionId: z.string().min(1).max(256) })
const change = subject.extend({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) })
const directory = z.string().min(1).refine(isAbsolute)
const request = z.discriminatedUnion('action', [
  subject.extend({ action: z.literal('status') }),
  change.extend({ action: z.literal('bind'), root: directory }),
  change.extend({ action: z.literal('project'), projectDirectory: directory }),
  change.extend({ action: z.literal('disable') }),
  change.extend({ action: z.literal('enable') }),
])

export function soulKnowledgeRoutes(runtime: Pick<BridgeRuntime, 'deps' | 'scope'>) {
  return {
    soulKnowledge: async tx => {
      const parsed = request.safeParse(tx.record)
      if (!parsed.success) {
        const invalidPath = parsed.error.issues.some(issue => issue.path[0] === 'root' || issue.path[0] === 'projectDirectory')
        tx.write(400, { ok: false, code: 'bridge-request-invalid', message: invalidPath ? '请输入目录的绝对路径' : '请检查会话、操作和版本' })
        return
      }
      const input = parsed.data
      const { sessionId, expectedModuleId: moduleId } = input
      const dir = tx.module.authorize()
      if (!dir) return
      const owner = runtime.deps.knowledge?.()
      if (!owner || !readModuleFacts(dir).effectiveModules?.includes('soul-ledger')) {
        tx.write(403, { ok: false, message: '当前模块未启用记忆账本或知识库服务不可用' })
        return
      }
      const ctx = runtime.scope
      const live = () => (ctx.get('sessions') as { get(id: string): Agent['session'] | undefined } | undefined)?.get(sessionId)
      const session = live()
      if (!session || session.id !== sessionId || session.header.origin === 'subagent' || (session.header.delegationDepth ?? 0) > 0) {
        tx.write(403, { ok: false, message: '请在已打开的主会话中配置知识库' })
        return
      }
      const snapshot = () => {
        if (live() !== session || tx.editDir() !== dir || runtime.deps.knowledge?.() !== owner) throw new Error('会话或模块已变化，请刷新')
        const cwd = (ctx.get('workingDirectory') as { get(session: Agent['session']): string } | undefined)?.get(session) ?? session.header.cwd
        if (!cwd || !isAbsolute(cwd)) throw new Error('无法确定当前工作目录')
        return owner.settings(dir, sessionId, cwd)
      }
      try {
        const initial = snapshot()
        if (input.action === 'status') {
          tx.write(200, { ok: true, value: initial.view })
          return
        }
        const verify = () => {
          if (snapshot().view.revision !== input.expectedRevision) throw new Error('会话、模块或知识库状态已变化，请刷新')
        }
        const signal = new AbortController().signal
        if (input.action === 'bind') await owner.bind(dir, input.root, sessionId, initial.view.cwd, signal, verify)
        else {
          verify()
          await owner.manage(dir, { moduleId, action: input.action, expectedRevision: initial.bindingRevision,
            ...(input.action === 'project' ? { projectDirectory: input.projectDirectory } : {}) }, sessionId, signal, verify)
        }
        tx.write(200, { ok: true, value: snapshot().view })
      } catch (error) {
        tx.write(409, { ok: false, code: 'soul-knowledge-failed', message: failureReason(error) })
      }
    },
  } satisfies BridgeHandlers
}
