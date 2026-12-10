import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { parseDocument } from 'yaml'
import type { RuleRevisions } from '../shared/rules.ts'
import { assertModuleId, canonicalModulesRoot } from './module-install.ts'

export const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
export const revisionOf = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex')

export class ModuleWriteError extends Error {
  readonly status: 400 | 403 | 409 | 500
  readonly code: string
  readonly persisted: boolean
  readonly revisions?: RuleRevisions
  createdRuleId?: string
  activationPending?: string
  constructor(message: string, status: 400 | 403 | 409 | 500 = 400, code = 'rules-invalid', persisted = false, revisions?: RuleRevisions) {
    super(message); this.name = 'ModuleWriteError'; this.status = status; this.code = code
    this.persisted = persisted; this.revisions = revisions
  }
}

export const SHARED_ALIAS_CODE = 'shared-alias'

function changedUnownedKeys(before: Record<string, unknown>, after: Record<string, unknown>, owns: readonly string[]): string[] {
  const owned = new Set(owns)
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  return [...keys].filter(key => !owned.has(key) && !isDeepStrictEqual(before[key], after[key]))
}

const sharedAliasError = (message: string, changed: readonly string[]): ModuleWriteError =>
  new ModuleWriteError(changed.length === 0 ? message : `${message}（连带改了 ${changed.join('、')}）`, 400, SHARED_ALIAS_CODE)

export function serializeWithoutSharedAlias(doc: ReturnType<typeof parseDocument>, expected: unknown, message: string): string {
  try {
    const text = doc.toString()
    if (!isDeepStrictEqual(doc.toJS(), expected)) throw new Error('shared alias changed')
    return text
  } catch {
    let changed: string[] = []
    try {
      changed = changedUnownedKeys(record(expected) ? expected : {}, doc.toJS() as Record<string, unknown>, [])
    } catch {}
    throw sharedAliasError(message, changed)
  }
}

export function assertUnownedUnchanged(before: unknown, doc: ReturnType<typeof parseDocument>, owns: readonly string[], message: string): void {
  let after: Record<string, unknown>
  try {
    after = doc.toJS() as Record<string, unknown>
  } catch {
    throw sharedAliasError(message, [])
  }
  const changed = changedUnownedKeys(record(before) ? before : {}, after, owns)
  if (changed.length > 0) throw sharedAliasError(message, changed)
}

export function deleteYamlPath(doc: ReturnType<typeof parseDocument>, path: string[]): void {
  if (doc.hasIn(path)) doc.deleteIn(path)
}

export function assertPlain(path: string, directory = false): void {
  const stat = lstatSync(path)
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) throw new ModuleWriteError(`规则切片路径不是普通${directory ? '目录' : '文件'}：${path}`)
}
export function canonicalDirectory(directory: string): string {
  const absolute = resolve(directory)
  assertPlain(dirname(absolute), true)
  assertPlain(absolute, true)
  return realpathSync(absolute)
}
export function moduleLocation(directory: string): string {
  const absolute = resolve(directory)
  if (existsSync(absolute)) return canonicalDirectory(absolute)
  const id = process.platform === 'win32' ? basename(absolute).toLowerCase() : basename(absolute)
  assertModuleId(id)
  return join(canonicalModulesRoot(dirname(absolute)), id)
}

export const directoryKey = (directory: string): string => process.platform === 'win32' ? directory.toLowerCase() : directory
const lockDirectory = (directory: string): string => join(dirname(directory), '.' + basename(directory) + '.locks')
const activeKeys = new Set<string>()
export const active: ReadonlySet<string> = activeKeys
const busy = (): ModuleWriteError => new ModuleWriteError('模块保存或恢复正在进行，请重试', 409, 'rules-conflict')

export function processLocks(directory: string, own?: string, recover = false): boolean {
  const locks = lockDirectory(directory)
  let names: string[]
  try { assertPlain(locks, true); names = readdirSync(locks) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
  let occupied = false
  for (const name of names) {
    if (name === own) continue
    const match = /^([1-9][0-9]*)-([a-f0-9-]{36})\.lock$/.exec(name)
    if (!match) throw new ModuleWriteError('模块锁目录含未知文件，拒绝自动清理', 409, 'rules-conflict')
    const path = join(locks, name)
    try { assertPlain(path) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
    let live = true
    try { process.kill(Number(match[1]), 0) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') live = false }
    if (live) occupied = true
    else if (recover) rmSync(path, { force: true })
  }
  return occupied
}

export function withModuleLock<T>(root: string, id: string, action: () => T): T {
  assertModuleId(id)
  const dir = join(canonicalModulesRoot(root), id), key = directoryKey(dir)
  if (active.has(key)) throw busy()
  const locks = lockDirectory(dir)
  const token = process.pid + '-' + randomUUID() + '.lock'
  const file = join(locks, token)
  for (let attempt = 0; ; attempt++) {
    try {
      mkdirSync(locks, { recursive: true })
      assertPlain(locks, true)
      writeFileSync(file, JSON.stringify({ pid: process.pid, token }), { flag: 'wx', encoding: 'utf8' })
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || attempt === 2) throw error
    }
  }
  const release = () => {
    activeKeys.delete(key)
    rmSync(file, { force: true })
    try { rmdirSync(locks) } catch {}
  }
  try {
    if (processLocks(dir, token, true)) throw busy()
    activeKeys.add(key)
    const result = action()
    if (result instanceof Promise) return result.finally(release) as T
    release()
    return result
  } catch (error) {
    release()
    throw error
  }
}
