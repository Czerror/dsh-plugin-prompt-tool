import { isTimelineSource } from './capability-resources.ts'
import type { KnowledgeDocument } from './module-retrieval.ts'
import { lstatSync, mkdirSync, realpathSync, readFileSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { revisionOf } from './module-write.ts'
import { assertModuleSnapshotSource, assertNoModuleLinks } from './module-install.ts'
import { ensureDataDirectory } from './module-file-path.ts'
import { packageModulesDir } from './module-dirs.ts'
import { readNamedModuleMeta } from './module-slices.ts'
import type { Binding } from './soul-binding.ts'

const protectedPath = (path: string) => path.split('/').some(part => isTimelineSource(part.toLowerCase()) || /^(?:\.soul|\.runtime|SELF(?:\..*)?|AGENTS\.md|CLAUDE\.md|ledger(?:\..*)?|state(?:-.*)?\.json)$/i.test(part))
export function safePath(path: unknown): asserts path is string {
  if (typeof path !== 'string' || !path || path.includes('\\') || path.includes(':') || path.includes('\0') || isAbsolute(path) || path.split('/').some(p => !p || p === '.' || p === '..') || protectedPath(path)) throw new Error('知识库资料范围非法或属于保护区域')
}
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
  if (stat.isSymbolicLink()) throw new Error('知识库路径含链接，授权不可用')
  if (!stat.isDirectory()) throw new Error('知识库根不是目录')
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
export function assertSourceRoot(current: Pick<Binding, 'root' | 'identity'>, verified?: Set<string>) {
  if (identity(current.root, verified) !== current.identity) throw new Error('资料目录身份已变化')
}
export const assertRoot = (directory: string, current: Pick<Binding, 'directory' | 'moduleIdentity' | 'root' | 'identity'>, verifiedModuleStamp?: string) => {
  if (verifiedModuleStamp === undefined) assertModuleSnapshotSource(dirname(directory), basename(directory))
  else if (moduleStamp(directory) !== verifiedModuleStamp) throw new Error('来源模块身份已变化，请重新预览确认')
  const verified = new Set<string>()
  if (identity(directory, verified) !== current.moduleIdentity) throw new Error('来源模块身份已变化，请重新预览确认')
  if (current.root === memoryRoot(current.directory)) assertSourceRoot(current, verified)
  return verified
}
export const assertIdentity = (directory: string, current: Binding, verifiedModuleStamp?: string) => {
  const verified = assertRoot(directory, current, verifiedModuleStamp)
  if (current.root !== memoryRoot(current.directory)) assertSourceRoot(current, verified)
  for (const path of [...current.read, ...current.write]) {
    safePath(path)
    const absolute = join(current.root, path)
    const parent = dirname(absolute)
    if (!verified.has(parent)) checkedDirectory(parent, verified)
    const stat = lstatSync(absolute)
    if (stat.isSymbolicLink() || current.read.includes(path) && !stat.isFile() || current.write.includes(path) && !stat.isDirectory()) throw new Error('授权资料类型已变化或被替换为链接')
  }
}

export const readSource = (value: Binding, item: NonNullable<Binding['sources']>[number]): KnowledgeDocument => {
  safePath(item.path)
  if (!value.read.includes(item.path)) throw new Error('来源不在已确认读取范围')
  assertSourceRoot(value)
  identity(dirname(join(value.root, item.path)))
  const stat = lstatSync(join(value.root, item.path))
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error('知识来源不可读取')
  const content = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(join(value.root, item.path)))
  const revision = revisionOf(content)
  if (revision !== item.version) throw new Error('知识来源版本变化，请重新预览确认')
  return { kind: 'knowledge', moduleId: basename(value.directory), root: revisionOf(JSON.stringify([value.identity, value.moduleIdentity, value.generation ?? null])), path: item.path, scope: item.scope, sourceId: item.id, revision, content }
}
