import { isTimelineSource } from './capability-resources.ts'
import type { KnowledgeDocument } from './module-retrieval.ts'
import { constants, lstatSync, mkdirSync, realpath, realpathSync, readFileSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { lstat, open, opendir } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { canonicalDirectory, revisionOf } from './module-write.ts'
import { assertModuleSnapshotSource } from './module-install.ts'
import { packageModulesDir } from './module-dirs.ts'
import { readNamedModuleMeta } from './module-slices.ts'
import type { SoulKnowledgeRequest } from './soul-knowledge.ts'
import type { Binding } from './soul-binding.ts'

const protectedPath = (path: string) => path.split('/').some(part => isTimelineSource(part.toLowerCase()) || /^(?:\.soul|\.runtime|SELF(?:\..*)?|AGENTS\.md|CLAUDE\.md|ledger(?:\..*)?|state(?:-.*)?\.json)$/i.test(part))
export function safePath(path: unknown): asserts path is string {
  if (typeof path !== 'string' || !path || path.includes('\\') || path.includes(':') || path.includes('\0') || isAbsolute(path) || path.split('/').some(p => !p || p === '.' || p === '..') || protectedPath(path)) throw new Error('知识库资料范围非法或属于保护区域')
}
export function assertWritableRoot(physical: string) {
  const path = relative(realpathSync(packageModulesDir()), physical)
  if (path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)) throw new Error('系统模块目录只读，不能写入知识库')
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
const realpathAsync = promisify(realpath)
function fileVersion(stat: Stats) {
  return revisionOf(JSON.stringify([stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]))
}
async function asyncIdentity(path: string, check: () => void): Promise<string> {
  const absolute = resolve(path), anchor = parse(absolute).root
  let current = anchor
  for (const part of relative(anchor, absolute).split(/[\\/]/).filter(Boolean)) {
    current = join(current, part)
    const stat = await lstat(current)
    check()
    if (!stat.isDirectory()) throw new Error('知识库路径含链接或非目录，授权不可用')
  }
  const stat = await lstat(absolute)
  check()
  if (!stat.isDirectory()) throw new Error('知识库根不是目录')
  const physical = await realpathAsync(absolute)
  check()
  const resolved = await lstat(physical)
  check()
  if (!resolved.isDirectory() || resolved.dev !== stat.dev || resolved.ino !== stat.ino) throw new Error('知识库实际路径已变化，请重新预览')
  return revisionOf(JSON.stringify([physical, stat.dev, stat.ino, stat.birthtimeMs]))
}
async function selectedFileDigest(path: string, version: string, buffer: Buffer, check: () => void) {
  const changed = () => new Error('所选旧资料已变化，请重新预览')
  check()
  await asyncIdentity(dirname(path), check)
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = await file.stat()
    check()
    await asyncIdentity(dirname(path), check)
    const current = await lstat(path)
    check()
    if (!stat.isFile() || !current.isFile() || fileVersion(stat) !== version || fileVersion(current) !== version) throw changed()
    const hash = createHash('sha256')
    let remaining = stat.size
    while (remaining > 0) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(remaining, buffer.length), null)
      check()
      if (bytesRead === 0) throw changed()
      hash.update(buffer.subarray(0, bytesRead))
      remaining -= bytesRead
    }
    if (fileVersion(await file.stat()) !== version) throw changed()
    return hash.digest('hex')
  } finally { await file.close() }
}
async function rootSnapshot(root: string, check: () => void, writeOnly?: readonly string[]) {
  const parent = await asyncIdentity(dirname(root), check)
  const changed = () => new Error('知识库目录已变化，预览已失效，请重新预览')
  let rootStat: Stats
  try { rootStat = await lstat(root) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    check()
    if (await asyncIdentity(dirname(root), check) !== parent) throw changed()
    if (lstatSync(root, { throwIfNoEntry: false })) throw changed()
    return { identity: null, parent, entries: [] }
  }
  check()
  if (!rootStat.isDirectory()) throw changed()
  const rootIdentity = await asyncIdentity(root, check)
  type DirectoryVersion = { path: string; version: string }
  const rootVersion = { path: root, version: fileVersion(rootStat) }
  const directories = [rootVersion]
  async function verify(directory: DirectoryVersion) {
    const stat = await lstat(directory.path)
    check()
    if (!stat.isDirectory() || fileVersion(stat) !== directory.version) throw changed()
  }
  async function verifyChain(chain: DirectoryVersion[]) {
    if (await asyncIdentity(root, check) !== rootIdentity) throw changed()
    for (const directory of chain) await verify(directory)
  }
  const entries: { path: string; size: number; kind: string; version: string }[] = []
  if (writeOnly) {
    for (const path of writeOnly) {
      const stat = lstatSync(join(root, path), { throwIfNoEntry: false })
      if (stat) entries.push({ path, size: stat.size, kind: stat.isDirectory() ? 'directory' : 'other', version: fileVersion(stat) })
    }
    return { identity: rootIdentity, parent, entries }
  }
  let enumerated = 0
  async function visit(chain: DirectoryVersion[], directory: string, prefix: string, depth: number): Promise<void> {
    await verifyChain(chain)
    const names: string[] = []
    const opened = await opendir(directory, { bufferSize: 1 })
    try {
      check()
      await verifyChain(chain)
      for (;;) {
        const item = await opened.read()
        check()
        if (!item) break
        enumerated++
        if (enumerated > 2000) throw new Error('知识库预览超过2000项，请选择更小的根')
        names.push(item.name)
      }
    } finally { await opened.close() }
    await verifyChain(chain)
    for (const name of names.sort()) {
      const path = prefix + name, absolute = join(directory, name), stat = await lstat(absolute)
      check()
      const version = fileVersion(stat)
      entries.push({ path, size: stat.size, kind: stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'special', version })
      if (stat.isDirectory() && !protectedPath(path)) {
        if (depth >= 8) throw new Error('知识库层级过深，请选择更小的根')
        const child = { path: absolute, version }
        directories.push(child)
        await visit([...chain, child], absolute, path + '/', depth + 1)
      }
    }
    await verifyChain(chain)
  }
  await visit([rootVersion], root, '', 0)
  for (const directory of directories) await verify(directory)
  if (await asyncIdentity(root, check) !== rootIdentity || await asyncIdentity(dirname(root), check) !== parent) throw changed()
  return { identity: rootIdentity, parent, entries }
}

export const moduleStamp = (directory: string) => {
  return revisionOf(JSON.stringify([identity(directory), readNamedModuleMeta(directory).revision]))
}
export const assertRoot = (directory: string, current: Pick<Binding, 'moduleIdentity' | 'root' | 'identity'>, verifiedModuleStamp?: string) => {
  if (verifiedModuleStamp === undefined) assertModuleSnapshotSource(dirname(directory), basename(directory))
  else if (moduleStamp(directory) !== verifiedModuleStamp) throw new Error('来源模块身份已变化，请重新预览确认')
  const verified = new Set<string>()
  if (identity(directory, verified) !== current.moduleIdentity) throw new Error('来源模块身份已变化，请重新预览确认')
  if (identity(current.root, verified) !== current.identity) throw new Error('知识库真实身份已变化，请重新预览确认')
  return verified
}
export const assertIdentity = (directory: string, current: Binding, verifiedModuleStamp?: string) => {
  const verified = assertRoot(directory, current, verifiedModuleStamp)
  for (const path of [...current.read, ...current.write]) {
    safePath(path)
    const absolute = join(current.root, path)
    const parent = dirname(absolute)
    if (!verified.has(parent)) checkedDirectory(parent, verified)
    const stat = lstatSync(absolute)
    if (stat.isSymbolicLink() || current.read.includes(path) && !stat.isFile() || current.write.includes(path) && !stat.isDirectory()) throw new Error('授权资料类型已变化或被替换为链接')
  }
}

export const prepareTarget = (directory: string, request: SoulKnowledgeRequest) => {
  if (!request || Object.keys(request).some(k => !['moduleId', 'action', 'root', 'read', 'write', 'expectedRevision'].includes(k)) || request.moduleId !== basename(directory)) throw new Error('知识库请求必须声明准确模块主语，不能含未知字段')
  if (request.root !== undefined && (typeof request.root !== 'string' || !isAbsolute(request.root))) throw new Error('知识库根必须为绝对路径')
  const root = resolve(request.root ?? join(directory, 'data'))
  if (root.split(/[\\/]/).some(part => /^\.(?:soul|runtime)$/i.test(part))) throw new Error('不能将运行状态保护区域作为知识库根')
  const read = request.read ?? [], write = request.write ?? []
  if (!Array.isArray(read) || !Array.isArray(write) || read.length > 200 || write.length > 2) throw new Error('知识库授权范围非法')
  for (const path of [...read, ...write]) safePath(path)
  if (write.some(path => !['general', 'projects'].includes(path))) throw new Error('写入范围只能明确选择general或projects')
  const stamp = moduleStamp(directory)
  assertModuleSnapshotSource(dirname(directory), basename(directory))
  if (moduleStamp(directory) !== stamp) throw new Error('来源模块身份已变化，请重新预览确认')
  return { root, read: [...read], write: [...write], stamp }
}
export const inspectTarget = async (id: string, directory: string, target: ReturnType<typeof prepareTarget>, check: () => void, revision: () => string | undefined, writeOnly = false) => {
  const { root, read, write, stamp } = target
  const snapshot = await rootSnapshot(root, check, writeOnly ? write : undefined)
  check()
  if (!snapshot.identity || write.length) assertWritableRoot(realpathSync(snapshot.identity ? root : dirname(root)))
  if (moduleStamp(directory) !== stamp) throw new Error('来源模块身份已变化，请重新预览确认')
  const byPath = new Map(snapshot.entries.map(entry => [entry.path, entry]))
  const selected = [...new Set(read)].map(path => {
    const entry = byPath.get(path)
    if (entry?.kind !== 'file') throw new Error('所选旧资料不存在或不是普通文件')
    return entry
  })
  for (const path of write) {
    const entry = byPath.get(path)
    if (entry && entry.kind !== 'directory') throw new Error('拟创建范围已被文件或链接占用')
  }
  const metadataRevision = revisionOf(JSON.stringify([id, stamp, root, read, write, snapshot, revision() ?? null]))
  return { snapshot, byPath, selected, metadataRevision }
}
export const digestSelection = async (root: string, selected: Awaited<ReturnType<typeof inspectTarget>>['selected'], check: () => void) => {
  const buffer = Buffer.allocUnsafe(64 * 1024), digests: string[] = []
  for (const { path, version } of selected) digests.push(await selectedFileDigest(join(root, path), version, buffer, check))
  return digests
}
export const stalePreview = () => new Error('知识库预览已失效，请重新预览确认')
const recheckGrants = (root: string, read: string[], write: string[], value: Awaited<ReturnType<typeof inspectTarget>>) => {
  if (identity(dirname(root)) !== value.snapshot.parent) throw stalePreview()
  if (!value.snapshot.identity && lstatSync(root, { throwIfNoEntry: false })) throw stalePreview()
  if (value.snapshot.identity && identity(root) !== value.snapshot.identity) throw stalePreview()
  const reviewed = new Set<string>()
  for (const path of read) {
    const parts = path.split('/')
    let prefix = ''
    for (const [index, part] of parts.entries()) {
      prefix += prefix ? '/' + part : part
      if (reviewed.has(prefix)) continue
      const stat = lstatSync(join(root, prefix), { throwIfNoEntry: false })
      if (!stat || !(index === parts.length - 1 ? stat.isFile() : stat.isDirectory()) || fileVersion(stat) !== value.byPath.get(prefix)?.version) throw stalePreview()
      reviewed.add(prefix)
    }
  }
  for (const path of write) {
    const stat = lstatSync(join(root, path), { throwIfNoEntry: false }), entry = value.byPath.get(path)
    if (entry ? !stat?.isDirectory() || fileVersion(stat) !== entry.version : stat !== undefined) throw stalePreview()
  }
}

export const commitTarget = (directory: string, target: ReturnType<typeof prepareTarget>, value: Awaited<ReturnType<typeof inspectTarget>>, previous?: Binding): Binding => {
  const { root, read, write } = target
  recheckGrants(root, read, write, value)
  if (!value.snapshot.identity) mkdirSync(root)
  for (const path of write) if (!value.byPath.has(path)) mkdirSync(join(root, path))
  const revision = revisionOf(randomUUID())
  return previous ? { ...previous, write, revision } : {
    directory: canonicalDirectory(directory), moduleIdentity: identity(directory), root: realpathSync(root), identity: identity(root),
    read, write, revision, generation: randomUUID(),
  }
}

export const readSource = (value: Binding, item: NonNullable<Binding['sources']>[number]): KnowledgeDocument => {
  safePath(item.path)
  if (!value.read.includes(item.path)) throw new Error('来源不在已确认读取范围')
  identity(dirname(join(value.root, item.path)))
  const stat = lstatSync(join(value.root, item.path))
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error('知识来源不可读取')
  const content = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(join(value.root, item.path)))
  const revision = revisionOf(content)
  if (revision !== item.version) throw new Error('知识来源版本变化，请重新预览确认')
  return { kind: 'knowledge', moduleId: basename(value.directory), root: revisionOf(JSON.stringify([value.identity, value.moduleIdentity, value.generation ?? null])), path: item.path, scope: item.scope, sourceId: item.id, revision, content }
}
