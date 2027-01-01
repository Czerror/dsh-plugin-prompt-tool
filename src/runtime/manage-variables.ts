import type { Context } from '@deepseek-ai/cordis'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { MODULE_TOOL_NAMES } from '../shared/capabilities/module-configuration.ts'
import { editModuleVariables, readLocalModuleVariables, readModuleVariables } from '../host/module-variables.ts'
import type { ModuleVariableRevisions, ModuleVariablesResult } from '../host/module-variables.ts'
import { assertVariableValues } from '../host/module-slices.ts'
import { ModuleWriteError } from '../host/module-write.ts'
import { MODULE_ID_PARAM } from './module-tool-target.ts'
import type { ModuleToolHost } from './module-tool-target.ts'
import type { SessionVariableOwner } from '../host/session-variables.ts'

export const variableRevisions = {
  type: 'object', additionalProperties: false, properties: {
    global: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true }, module: { type: 'string', required: true }, settings: { type: 'string', required: true },
    session: { oneOf: [{ type: 'string' }, { type: 'null' }] },
  },
} as const

export function registerManageVariablesTool(ctx: Context, host: Pick<ModuleToolHost, 'target'>, sessions?: () => SessionVariableOwner | undefined): () => void {
  const fiber = ctx.inject(['tools'], toolsCtx => toolsCtx.tools.register(defineTool({
    name: MODULE_TOOL_NAMES.variables,
    description: '读写持久变量。scope=session 按当前会话和模块（或配置的共享组）隔离，依次读取会话、模块、全局变量。scope=module 依次读取模块和全局变量。scope=global 仅读取全局变量。list 和 get 返回来源与版本。写入时将 revisions 传给 expectedRevisions。set 必须提供 value，空串有效。delete 删除当前范围的值后按上述顺序回查。session 需要宿主 storageDomain，不能指定其他会话。',
    parameters: {
      moduleId: MODULE_ID_PARAM,
      scope: { type: 'string', enum: ['global', 'module', 'session'], required: true },
      action: { type: 'string', enum: ['list', 'get', 'set', 'delete'], required: true },
      key: { type: 'string' }, value: { type: 'string' },
      expectedRevisions: { type: 'object', additionalProperties: true },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          moduleId: { type: 'string', required: true }, scope: { type: 'string', enum: ['global', 'module', 'session'], required: true },
          revisions: { ...variableRevisions, required: true },
          enabled: { type: 'boolean', required: true },
          variables: { type: 'object', additionalProperties: true }, sources: { type: 'object', additionalProperties: true },
          key: { type: 'string' }, value: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          source: { oneOf: [{ type: 'string', enum: ['global', 'module', 'session'] }, { type: 'null' }] },
          persisted: { type: 'boolean' }, publicationSuppressed: { type: 'boolean' }, publicationPending: { type: 'boolean' }, publicationError: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: (args, exec) => runVariables(host, sessions, args, exec),
  })))
  return () => { void fiber.dispose() }
}

export async function runVariables(
  host: Pick<ModuleToolHost, 'target'>,
  sessions: (() => SessionVariableOwner | undefined) | undefined,
  args: {
    moduleId: string
    scope: 'session' | 'module' | 'global'
    action: 'list' | 'get' | 'set' | 'delete'
    key?: string
    value?: string
    expectedRevisions?: unknown
  },
  exec: ToolExecution,
  query?: string,
) {
  if (Object.keys(args).some(key => !['moduleId', 'scope', 'action', 'key', 'value', 'expectedRevisions'].includes(key))) throw new ModuleWriteError('变量工具含未知字段')
  if (query !== undefined && args.action !== 'list') throw new ModuleWriteError('变量检索只接受 list')
  const writing = args.action === 'set' || args.action === 'delete'
  if (args.action === 'list' && args.key !== undefined || args.action !== 'set' && args.value !== undefined) throw new ModuleWriteError('该变量操作不接受 key 或 value')
  if (!writing && args.expectedRevisions !== undefined) throw new ModuleWriteError('读取变量不接受写入版本')
  if (args.action !== 'list') {
    if (typeof args.key !== 'string') throw new ModuleWriteError('变量操作需要 key')
    assertVariableValues({ [args.key]: '' })
  }
  if (args.action === 'set' && typeof args.value !== 'string') throw new ModuleWriteError('set 必须提供字符串 value，允许空串')
  if (writing && args.expectedRevisions === undefined) throw new ModuleWriteError('写变量必须提供 expectedRevisions')
  exec.signal.throwIfAborted()
  const target = host.target(exec, args.moduleId)
  const changes = () => ({ [args.key!]: args.action === 'delete' ? null : args.value! })
  let saved: ModuleVariablesResult | undefined
  let session: ReturnType<SessionVariableOwner['read']> | undefined
  const state = writing && args.scope !== 'session' ? (saved = editModuleVariables(target.dir, {
    scope: args.scope, changes: changes(), expectedRevisions: args.expectedRevisions as Partial<ModuleVariableRevisions>,
  })) : readModuleVariables(target.dir)
  if (args.scope === 'session') {
    const sessionId = exec.agent?.session.id, owner = sessions?.()
    if (!sessionId || !owner) throw new ModuleWriteError('会话变量需要真实会话与宿主 storageDomain')
    if (!state.enabled) throw new ModuleWriteError('变量求值已关闭')
    const revisions = args.expectedRevisions as (Partial<ModuleVariableRevisions> & { session?: string | null }) | undefined
    if (writing && (!revisions || !Object.hasOwn(revisions, 'session'))) throw new ModuleWriteError('会话写入需要 session 版本')
    const { session: expectedRevision, ...expectedDependencies } = revisions ?? {}
    const assertAuthorized = () => {
      exec.signal.throwIfAborted()
      if (sessions?.() !== owner || exec.agent?.session.id !== sessionId || host.target(exec, args.moduleId).dir !== target.dir) throw new ModuleWriteError('会话变量来源或身份已变化')
      if (!readLocalModuleVariables(target.dir).enabled) throw new ModuleWriteError('变量求值已关闭')
    }
    session = writing ? await owner.edit(target.dir, sessionId, {
      changes: changes(), expectedRevision: expectedRevision!, expectedDependencies,
    }, { signal: exec.signal, assertAuthorized }) : owner.read(target.dir, sessionId)
    if (writing) {
      try { assertAuthorized() }
      catch { return { moduleId: target.id, scope: args.scope, revisions: { ...state.revisions, session: session.revision }, enabled: false, persisted: true, publicationSuppressed: true } }
    }
  }
  const effective = session ? { ...state.effective, ...session.variables } : args.scope === 'global' ? state.global : state.effective
  const needle = query?.trim().toLowerCase()
  const variables = needle ? Object.fromEntries(Object.entries(effective).filter(([key, value]) =>
    key.toLowerCase().includes(needle) || value.toLowerCase().includes(needle))) : effective
  const source = (key: string): 'session' | 'module' | 'global' | null =>
    session && Object.hasOwn(session.variables, key) ? 'session'
      : args.scope !== 'global' && Object.hasOwn(state.module, key) ? 'module'
        : Object.hasOwn(effective, key) && Object.hasOwn(state.global, key) ? 'global' : null
  return {
    moduleId: target.id, scope: args.scope, enabled: state.enabled,
    revisions: session ? { ...state.revisions, session: session.revision } : state.revisions,
    ...(args.action === 'list' ? { variables, sources: Object.fromEntries(Object.keys(variables).map(key => [key, source(key)])) }
      : { key: args.key!, value: Object.hasOwn(variables, args.key!) ? variables[args.key!]! : null, source: source(args.key!) }),
    ...(writing ? { persisted: true } : {}),
    ...(saved?.publicationPending === undefined ? {} : { publicationPending: saved.publicationPending }),
    ...(saved?.publicationError === undefined ? {} : { publicationError: saved.publicationError }),
  }
}
