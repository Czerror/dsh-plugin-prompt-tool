import { readModuleVariables, readLocalModuleVariables, editModuleVariables } from '../host/module-variables.ts'
import type { ModuleVariablesEdit } from '../host/module-variables.ts'
import type { ModuleVariableRevisions } from '../shared/module-variables.ts'
import type { SessionVariableOwner } from '../host/session-variables.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ModuleWriteError } from '../host/module-write.ts'
import { assertModuleDirectory, assertModuleId, assertModuleSnapshotSource } from '../host/module-install.ts'
import { join } from 'node:path'
import { loadModuleDefinition } from '../host/module-slices.ts'

interface VariableEvaluationContext { agent?: unknown; signal?: AbortSignal }
interface VariableRuntimeOptions {
  sessionVariables?: () => SessionVariableOwner | undefined
  runtimeValue?: (id: string, key: string, agent: Agent, signal?: AbortSignal) => string | undefined
}
type VariableEdit = Omit<ModuleVariablesEdit, 'scope' | 'expectedRevisions'> & {
  scope: 'global' | 'module' | 'session'
  expectedRevisions: Partial<ModuleVariableRevisions> & { session?: string | null }
}

export function createModuleVariableAdapter(moduleRoot: string, options: VariableRuntimeOptions = {}) {
  const directory = (id: string) => assertModuleDirectory(moduleRoot, id)
  const sessionOf = (context: VariableEvaluationContext) => {
    context.signal?.throwIfAborted()
    const agent = context.agent as Agent | undefined
    if (!agent?.session?.id) throw new ModuleWriteError('会话变量缺少实际 Agent 身份')
    return agent.session.id
  }
  const ownerOf = () => {
    const owner = options.sessionVariables?.()
    if (!owner) throw new ModuleWriteError('会话变量需要宿主 storageDomain，当前不可用', 409, 'session-variables-unavailable')
    return owner
  }
  return {
    read: (id: string, context: VariableEvaluationContext = {}) => {
      assertModuleId(id)
      context.signal?.throwIfAborted()
      const state = readModuleVariables(join(moduleRoot, id))
      const owner = options.sessionVariables?.()
      const sessionId = context.agent ? sessionOf(context) : undefined
      const assertCurrent = (current: VariableEvaluationContext = {}) => {
        current.signal?.throwIfAborted()
        const dir = assertModuleSnapshotSource(moduleRoot, id)
        const currentState = readModuleVariables(dir)
        if (!currentState.enabled || state.variableGroup !== currentState.variableGroup) throw new ModuleWriteError('变量求值已关闭或共享组已变化')
        if (state.moduleRefs?.size !== currentState.moduleRefs?.size) throw new ModuleWriteError('变量引用已变化')
        if (state.moduleRefs) for (const [name, ref] of state.moduleRefs) {
          const active = currentState.moduleRefs?.get(name)
          if (active?.moduleId !== ref.moduleId || active.key !== ref.key || !!active.revision !== !!ref.revision) {
            throw new ModuleWriteError(`变量引用已变化：${name}`)
          }
        }
        if (owner && sessionId !== undefined && (options.sessionVariables?.() !== owner || sessionOf(current) !== sessionId)) throw new ModuleWriteError('会话变量来源或身份已变化')
      }
      if (!state.enabled || !owner || sessionId === undefined) return { ...state, assertCurrent }
      const session = owner.read(join(moduleRoot, id), sessionId)
      return { ...state, session: session.variables, effective: { ...state.effective, ...session.variables },
        revisions: { ...state.revisions, session: session.revision }, assertCurrent }
    },
    readRuntime: (id: string, key: string, context: VariableEvaluationContext = {}) => {
      sessionOf(context)
      if (!readLocalModuleVariables(join(moduleRoot, id)).enabled) return undefined
      return options.runtimeValue?.(id, key, context.agent as Agent, context.signal)
    },
    commit: (id: string, request: VariableEdit, context: VariableEvaluationContext = {}) => {
      context.signal?.throwIfAborted()
      const dir = directory(id)
      const { session, ...dependencies } = request.expectedRevisions
      if (request.scope === 'session') {
        if (!Object.hasOwn(request.expectedRevisions, 'session') || !request.changes || request.values !== undefined || request.enabled !== undefined) {
          throw new ModuleWriteError('会话变量提交需要 changes 与 session 版本')
        }
        const sessionId = sessionOf(context), owner = ownerOf()
        return owner.edit(dir, sessionId, { changes: request.changes, expectedRevision: session!, expectedDependencies: dependencies }, {
          signal: context.signal,
          assertAuthorized: () => {
            if (ownerOf() !== owner || sessionOf(context) !== sessionId || directory(id) !== dir) throw new ModuleWriteError('会话变量来源或身份已变化')
            if (!readLocalModuleVariables(dir).enabled) throw new ModuleWriteError('变量求值已关闭')
          },
        }).then(({ persisted }) => ({ persisted }))
      }
      const checkSession = Object.hasOwn(request.expectedRevisions, 'session') ? () => {
        if (ownerOf().read(dir, sessionOf(context)).revision !== session) throw new ModuleWriteError('会话变量已变化，请重新读取', 409, 'session-variables-conflict')
      } : undefined
      return editModuleVariables(dir, { ...request, scope: request.scope, expectedRevisions: dependencies }, { checkSession })
    },
    publish: (id: string) => { loadModuleDefinition(directory(id)); },
  }
}
