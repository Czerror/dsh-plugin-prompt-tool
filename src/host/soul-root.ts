import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { revisionOf } from './module-write.ts'
import { assertModuleSnapshotSource, assertNoModuleLinks } from './module-install.ts'
import { ensureDataDirectory } from './module-file-path.ts'
import { packageModulesDir } from './module-dirs.ts'
import { readNamedModuleMeta } from './module-slices.ts'
import type { Binding } from './soul-binding.ts'

export const memoryRoot = (directory: string) => join(directory, 'data', '.soul', 'memory')
export function ensureMemoryRoot(directory: string) {
  assertModuleSnapshotSource(dirname(directory), basename(directory))
  const path = relative(realpathSync(packageModulesDir()), realpathSync(directory))
  if (path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)) throw new Error('系统模块目录只读，不能写入共享记忆')
  const root = memoryRoot(directory)
  ensureDataDirectory(directory)
  assertNoModuleLinks(root)
  mkdirSync(root, { recursive: true })
  assertNoModuleLinks(root)
  return realpathSync(root)
}
function checkedDirectory(absolute: string, verified?: Set<string>): Stats {
  const parent = dirname(absolute)
  if (parent !== absolute && !verified?.has(parent)) checkedDirectory(parent, verified)
  const stat = lstatSync(absolute)
  if (stat.isSymbolicLink()) throw new Error('共享记忆路径含链接，授权不可用')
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
export const assertRoot = (directory: string, current: Binding, verifiedModuleStamp?: string) => {
  if (verifiedModuleStamp === undefined) assertModuleSnapshotSource(dirname(directory), basename(directory))
  else if (moduleStamp(directory) !== verifiedModuleStamp) throw new Error('来源模块身份已变化，请重新预览确认')
  const verified = new Set<string>()
  if (identity(directory, verified) !== current.moduleIdentity) throw new Error('来源模块身份已变化，请重新预览确认')
  if (identity(memoryRoot(directory), verified) !== current.identity) throw new Error('共享记忆目录身份已变化')
}
