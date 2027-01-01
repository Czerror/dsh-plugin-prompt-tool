import { randomUUID } from 'node:crypto'
import { basename, dirname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { createTargetQueue } from '../shared/target-queue.ts'
import { assertModuleDirectory, assertModuleSnapshotSource } from './module-install.ts'
import { assertVariableValues, normalizeVariableGroup, readNamedModuleMeta } from './module-slices.ts'
import { directoryKey, ModuleWriteError, revisionOf } from './module-write.ts'
import { withVariableDependencies } from './module-variables.ts'
import type { ModuleVariableRevisions } from './module-variables.ts'

const listeners = new Set<(directory: string, sessionId: string) => void>()
export function subscribeSessionVariables(listener: (directory: string, sessionId: string) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

interface SessionVariableSnapshot { variables: Record<string, string>; revision: string | null }
export interface SessionVariableOwner {
  read(directory: string, sessionId: string): SessionVariableSnapshot
  edit(directory: string, sessionId: string, request: { changes: Record<string, string | null>; expectedRevision: string | null; expectedDependencies?: Partial<ModuleVariableRevisions> }, options?: { signal?: AbortSignal; assertAuthorized?: () => void }): Promise<SessionVariableSnapshot & { persisted: true }>
  dispose(): Promise<void>
}
const schema = z.object({ directory: z.string(), sessionId: z.string(), variables: z.record(z.string(), z.string()), revision: z.string().regex(/^[a-f0-9]{64}$/) }).superRefine((value, ctx) => {
  try { assertVariableValues(value.variables) } catch { ctx.addIssue({ code: 'custom', message: 'Invalid session variables' }) }
})
const definition = defineDomain({ name: 'prompt_tool_session_variables', version: 1, tables: { sessions: domainTable(schema) } })
const conflict = () => new ModuleWriteError('会话变量版本冲突，请重新读取', 409, 'session-variables-conflict')
function location(directory: string, sessionId: string) {
  if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 256) throw new ModuleWriteError('会话变量缺少实际会话身份')
  assertModuleSnapshotSource(dirname(directory), basename(directory))
  const meta = readNamedModuleMeta(directory)
  const dir = directoryKey(meta.dir)
  const group = meta.settings ? meta.settings.variableGroup : normalizeVariableGroup(meta.source.variableGroup, basename(meta.dir))
  const identity = group ? dirname(dir) + '\0group:' + group : dir
  return { directory: identity, sessionId, key: revisionOf(identity + '\0' + sessionId) }
}
const copy = (state: SessionVariableSnapshot): SessionVariableSnapshot => ({ variables: { ...state.variables }, revision: state.revision })

export async function openSessionVariables(facility: DomainFacility): Promise<SessionVariableOwner> {
  const domain = await facility.open(definition), table = domain.table('sessions'), queue = createTargetQueue()
  const pending = new Set<Promise<unknown>>()
  let active = true
  let disposal: Promise<void> | undefined
  const assertActive = () => { if (!active) throw new Error('会话变量owner已释放') }
  const snapshot = (target: ReturnType<typeof location>): SessionVariableSnapshot => {
    const current = table.get(target.key)
    if (!current) return { variables: {}, revision: null }
    if (current.directory !== target.directory || current.sessionId !== target.sessionId) throw new Error('会话变量身份不匹配')
    return copy(current)
  }
  return {
    read(directory, sessionId) {
      assertActive()
      return snapshot(location(directory, sessionId))
    },
    edit(directory, sessionId, request, options = {}) {
      const operation = Promise.resolve().then(() => {
        assertActive()
        if (!request || typeof request.changes !== 'object' || request.changes === null || Array.isArray(request.changes) || Object.keys(request).some(key => !['changes', 'expectedRevision', 'expectedDependencies'].includes(key))) throw new ModuleWriteError('会话变量请求字段非法')
        if (request.expectedRevision !== null && (typeof request.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(request.expectedRevision))) throw new ModuleWriteError('会话变量需要当前expectedRevision，首次为null')
        const dependencies = request.expectedDependencies
        if (dependencies !== undefined && (dependencies === null || typeof dependencies !== 'object' || Array.isArray(dependencies) || Object.entries(dependencies).some(([key, value]) => !['module', 'global', 'settings'].includes(key) || !(key === 'global' && value === null) && !(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))))) throw new ModuleWriteError('会话变量读取依赖版本非法')
        assertVariableValues(Object.fromEntries(Object.entries(request.changes).map(([key, value]) => [key, value === null ? '' : value])))
        const initial = location(directory, sessionId)
        return queue.run('variables', () => {
          assertActive(); options.signal?.throwIfAborted(); options.assertAuthorized?.()
          assertModuleDirectory(dirname(directory), basename(directory))
          return withVariableDependencies(directory, request.expectedDependencies ?? {}, async () => {
            assertActive(); options.signal?.throwIfAborted(); options.assertAuthorized?.()
            const target = location(directory, sessionId)
            if (target.key !== initial.key) throw conflict()
            const before = snapshot(target)
            if (before.revision !== request.expectedRevision) throw conflict()
            const variables = { ...before.variables }
            for (const [key, value] of Object.entries(request.changes)) {
              if (value === null) delete variables[key]
              else variables[key] = value
            }
            assertVariableValues(variables)
            if (isDeepStrictEqual(variables, before.variables)) return { ...before, persisted: true as const }
            const next = { directory: target.directory, sessionId, variables, revision: revisionOf(randomUUID()) }
            schema.parse(next)
            options.signal?.throwIfAborted(); options.assertAuthorized?.()
            await table.put(target.key, next)
            for (const listener of listeners) {
              try { listener(directory, sessionId) } catch {}
            }
            return { ...copy(next), persisted: true as const }
          })
        })
      })
      pending.add(operation)
      void operation.then(() => pending.delete(operation), () => pending.delete(operation))
      return operation
    },
    dispose() {
      if (!disposal) { active = false; disposal = Promise.allSettled(pending).then(() => domain.close()) }
      return disposal
    },
  }
}
