import { lstatSync, mkdirSync, readFileSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { basename, dirname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isMap, isScalar, parseDocument } from 'yaml'
import { dshHome, globalVariablesFile } from './paths.ts'
import { replaceVersionedText } from './versioned-text.ts'
import { assertVariableValues, commitModuleDefinition, loadModuleDefinition, normalizeVariableGroup, readModuleVariableMembers, readNamedModuleMeta } from './module-slices.ts'
import { record, ModuleWriteError, assertUnownedUnchanged, revisionOf, withModuleLock } from './module-write.ts'
import type { ModuleVariableRevisions, ModuleVariablesSnapshot } from '../shared/module-variables.ts'
export type { ModuleVariableRevisions } from '../shared/module-variables.ts'

export interface ModuleVariablesEdit {
  variableGroup?: string | null
  scope: 'global' | 'module'
  changes?: Record<string, string | null>
  values?: Record<string, string>
  enabled?: boolean
  expectedRevisions: Partial<ModuleVariableRevisions>
}
export interface ModuleVariablesResult extends ModuleVariablesSnapshot {
  persisted: true
  publicationPending?: boolean
  publicationError?: string
}
interface GlobalSnapshot {
  doc: ReturnType<typeof parseDocument>
  values: Record<string, string>
  revision: string | null
  mode?: number
}
const conflict = (): ModuleWriteError => new ModuleWriteError('模块或全局变量已变化，请重新读取', 409, 'module-variables-conflict')

function plain(path: string, directory = false): Stats | undefined {
  try {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) throw new ModuleWriteError(`变量路径不是普通${directory ? '目录' : '文件'}，拒绝链接：${path}`, 403, 'module-variables-path')
    return stat
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}
function readGlobal(): GlobalSnapshot {
  plain(dshHome(), true)
  plain(dirname(globalVariablesFile()), true)
  const stat = plain(globalVariablesFile())
  if (!stat) return { doc: parseDocument('variables: {}\n'), values: {}, revision: null }
  if (stat.size > 8 * 1024 * 1024) throw new ModuleWriteError('全局变量文件超过 8 MiB')
  const bytes = readFileSync(globalVariablesFile())
  const doc = parseDocument(new TextDecoder('utf-8', { fatal: true }).decode(bytes), { logLevel: 'silent' })
  if (doc.errors.length || !isMap(doc.contents)) throw new ModuleWriteError('全局变量 YAML 必须是有效对象')
  const source: unknown = doc.toJS()
  if (!record(source)) throw new ModuleWriteError('全局变量 YAML 必须是对象')
  const values = source.variables === undefined ? {} : source.variables
  assertVariableValues(values)
  return { doc, values, revision: revisionOf(bytes), mode: stat.mode }
}
type ModuleVariableMembers = ReturnType<typeof readModuleVariableMembers>
function snapshot(module: ModuleVariableMembers, global: GlobalSnapshot): ModuleVariablesSnapshot {
  return { global: { ...global.values }, module: { ...module.variables }, effective: { ...global.values, ...module.variables },
    ...(module.variableGroup ? { variableGroup: module.variableGroup } : {}),
    revisions: { global: global.revision, module: module.revisions.variables, settings: module.revisions.settings }, enabled: module.variablesEnabled }
}

export function readModuleVariables(directory: string): ModuleVariablesSnapshot {
  return snapshot(readModuleVariableMembers(directory), readGlobal())
}

function validateRequest(request: ModuleVariablesEdit): void {
  if (!record(request) || !['global', 'module'].includes(request.scope)
    || Object.keys(request).some(key => !['scope', 'changes', 'values', 'enabled', 'variableGroup', 'expectedRevisions'].includes(key))) throw new ModuleWriteError('变量请求 scope 或字段非法')
  if (request.variableGroup !== undefined && request.scope !== 'module') throw new ModuleWriteError('共享组只能在模块范围设置')
  if (request.changes !== undefined && request.values !== undefined
    || request.changes === undefined && request.values === undefined && request.enabled === undefined && request.variableGroup === undefined) throw new ModuleWriteError('变量请求必须声明 changes、values、共享组或模块开关，changes 与 values 不能混用')
  if (request.enabled !== undefined && (request.scope !== 'module' || typeof request.enabled !== 'boolean')) throw new ModuleWriteError('enabled 只接受模块范围的布尔值')
  if (request.values !== undefined) assertVariableValues(request.values)
  else if (request.changes !== undefined) {
    if (!record(request.changes)) throw new ModuleWriteError('changes 必须是字符串或 null 的对象')
    assertVariableValues(Object.fromEntries(Object.entries(request.changes).map(([key, value]) => [key, value === null ? '' : value])))
  }
  const revisions = request.expectedRevisions
  if (!record(revisions) || (request.values !== undefined || request.changes !== undefined) && !Object.hasOwn(revisions, request.scope)
    || (request.enabled !== undefined || request.variableGroup !== undefined) && !Object.hasOwn(revisions, 'settings')
    || Object.entries(revisions).some(([key, value]) => !['global', 'module', 'settings'].includes(key)
      || !(key === 'global' && value === null) && !(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)))) throw new ModuleWriteError('写变量必须提供有效的目标版本及读取依赖版本')
}
function checkRevisions(request: ModuleVariablesEdit, module: ModuleVariableMembers, global: GlobalSnapshot): void {
  if (Object.hasOwn(request.expectedRevisions, 'global') && request.expectedRevisions.global !== global.revision
    || Object.hasOwn(request.expectedRevisions, 'module') && request.expectedRevisions.module !== module.revisions.variables
    || Object.hasOwn(request.expectedRevisions, 'settings') && request.expectedRevisions.settings !== module.revisions.settings) throw conflict()
}

export function withVariableDependencies<T>(directory: string, expected: Partial<ModuleVariableRevisions>, action: () => T): T {
  const initial = readNamedModuleMeta(directory)
  readGlobal()
  mkdirSync(dirname(globalVariablesFile()), { recursive: true })
  plain(dirname(globalVariablesFile()), true)
  return withModuleLock(dirname(globalVariablesFile()), 'variables', () =>
    withModuleLock(dirname(initial.dir), basename(initial.dir), () => {
      checkRevisions({ scope: 'module', expectedRevisions: expected }, readModuleVariableMembers(initial.dir), readGlobal())
      return action()
    }))
}
function changedValues(previous: Record<string, string>, request: ModuleVariablesEdit): Record<string, string> {
  const values = { ...(request.values ?? previous) }
  for (const [key, value] of Object.entries(request.changes ?? {})) {
    if (value === null) delete values[key]
    else values[key] = value
  }
  assertVariableValues(values)
  return values
}
function replaceVariables(doc: ReturnType<typeof parseDocument>, values: Record<string, string>): void {
  const before = doc.toJS()
  const node = doc.get('variables', true)
  if (isMap(node)) {
    for (const key of node.items.map(pair => String(pair.key))) if (!Object.hasOwn(values, key)) node.delete(key)
    for (const [key, value] of Object.entries(values)) {
      const scalar = node.get(key, true)
      if (isScalar(scalar)) scalar.value = value
      else node.set(key, value)
    }
  } else doc.set('variables', values)
  assertUnownedUnchanged(before, doc, ['variables'], '变量 YAML 引用会改变其他字段，拒绝写入')
}

type VariableListener = (directory: string, scope: 'module' | 'global') => void
const listeners = new Set<VariableListener>()
export function subscribeModuleVariables(listener: VariableListener) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function editModuleVariables(directory: string, request: ModuleVariablesEdit, options: { checkSession?: () => void } = {}): ModuleVariablesResult {
  validateRequest(request)
  const initial = readNamedModuleMeta(directory)
  readGlobal()
  mkdirSync(dirname(globalVariablesFile()), { recursive: true })
  plain(dirname(globalVariablesFile()), true)
  let changed = false
  const saved = withModuleLock(dirname(globalVariablesFile()), 'variables', (): ModuleVariablesResult => {
    if (request.scope === 'module') {
      const module = loadModuleDefinition(initial.dir), global = readGlobal()
      checkRevisions(request, module, global)
      options.checkSession?.()
      const values = changedValues(module.variables, request)
      const enabled = request.enabled ?? module.variablesEnabled
      const variableGroup = request.variableGroup === undefined ? module.variableGroup : normalizeVariableGroup(request.variableGroup, basename(initial.dir))
      if (isDeepStrictEqual(values, module.variables) && enabled === module.variablesEnabled && variableGroup === module.variableGroup) return { ...snapshot(module, global), persisted: true }
      changed = true
      if (variableGroup !== module.variableGroup) {
        if (variableGroup === undefined) module.doc.delete('variableGroup')
        else module.doc.set('variableGroup', variableGroup)
      }
      if (!isDeepStrictEqual(values, module.variables)) replaceVariables(module.doc, values)
      if (request.enabled !== undefined) {
        if (enabled) module.doc.delete('variablesEnabled')
        else module.doc.set('variablesEnabled', false)
      }
      try { return { ...snapshot(commitModuleDefinition(module, module.doc), global), persisted: true } }
      catch (error) {
        if (!(error instanceof ModuleWriteError) || !error.persisted || !error.revisions) throw error
        return { ...snapshot({ ...module, variables: values, variablesEnabled: enabled, variableGroup, revisions: error.revisions }, global), persisted: true, publicationPending: true, publicationError: error.message }
      }
    }
    return withModuleLock(dirname(initial.dir), basename(initial.dir), (): ModuleVariablesResult => {
      const module = readModuleVariableMembers(initial.dir), global = readGlobal()
      checkRevisions(request, module, global)
      options.checkSession?.()
      const values = changedValues(global.values, request)
      if (isDeepStrictEqual(values, global.values)) return { ...snapshot(module, global), persisted: true }
      replaceVariables(global.doc, values)
      const text = global.doc.toString()
      if (Buffer.byteLength(text) > 8 * 1024 * 1024) throw new ModuleWriteError('全局变量文件超过 8 MiB')
      replaceVersionedText({
        file: globalVariablesFile(),
        expectedRevision: global.revision,
        read: () => {
          const current = readGlobal()
          return { revision: current.revision, value: current, mode: current.mode }
        },
        prepare: () => text,
        recheck: current => { checkRevisions(request, readModuleVariableMembers(initial.dir), current); options.checkSession?.() },
        conflict,
      })
      changed = true
      return { ...snapshot(module, { ...global, values, revision: revisionOf(text) }), persisted: true }
    })
  })
  if (changed) for (const listener of listeners) listener(initial.dir, request.scope)
  return saved
}
