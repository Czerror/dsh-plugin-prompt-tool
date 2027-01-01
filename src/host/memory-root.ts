import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { revisionOf } from './module-write.ts'
import { assertModuleSnapshotSource, assertNoModuleLinks, modulePathExists } from './module-install.ts'
import { ensureLedgerDirectory, MEMORY_ROOT } from './capability-resources.ts'
import { packageModulesDir } from './module-dirs.ts'
import { readNamedModuleMeta } from './module-slices.ts'
import type { Binding } from './memory-storage.ts'

export function memoryRoot(directory: string) {
  return join(directory, MEMORY_ROOT)
}
export function ensureMemoryRoot(directory: string) {
  assertModuleSnapshotSource(dirname(directory), basename(directory))
  const path = relative(realpathSync(packageModulesDir()), realpathSync(directory))
  if (path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)) throw new Error('系统模块目录只读，不能写入共享记忆')
  const root = memoryRoot(directory)
  ensureLedgerDirectory(directory)
  assertNoModuleLinks(root)
  return realpathSync(root)
}
function checkedDirectory(absolute: string, verified?: Set<string>): Stats {
  const parent = dirname(absolute)
  if (parent !== absolute && !verified?.has(parent)) checkedDirectory(parent, verified)
  const stat = lstatSync(absolute)
  if (stat.isSymbolicLink()) throw new Error('共享记忆路径含链接')
  if (!stat.isDirectory()) throw new Error('共享记忆路径不是目录')
  verified?.add(absolute)
  return stat
}
export function identity(path: string, verified?: Set<string>): string {
  const absolute = resolve(path), stat = checkedDirectory(absolute, verified)
  return revisionOf(JSON.stringify([realpathSync(absolute), stat.dev, stat.ino, stat.birthtimeMs]))
}

export const moduleStamp = (directory: string) => {
  return revisionOf(JSON.stringify([identity(directory), readNamedModuleMeta(directory).revision]))
}
export function bindingForRoot(directory: string, current: Binding): Binding | undefined {
  assertModuleSnapshotSource(dirname(directory), basename(directory))
  const verified = new Set<string>()
  if (identity(directory, verified) !== current.moduleIdentity) {
    // 删除后用同一 ID 创建的空模块没有旧实例的记忆、暂停或学习状态。
    const root = memoryRoot(directory)
    assertNoModuleLinks(root)
    if (!modulePathExists(root)) return
    // 空目录及维护生成的诊断快照不属于旧记录。
    if (readdirSync(root).every(name => name === 'overview.md' || /^\.overview-.*\.tmp$/.test(name))) return
    throw new Error('模块身份已变化，请刷新')
  }
  if (identity(memoryRoot(directory), verified) !== current.identity) throw new Error('共享记忆目录身份已变化')
  return current
}
