import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve, toNamespacedPath } from 'node:path'
import { parseDocument, YAMLMap } from 'yaml'
import { MODULE_DEFINITION_FILE } from './paths.ts'
import { isModuleId } from '../shared/module-ids.ts'

export function assertModuleId(id: unknown): asserts id is string {
  if (!isModuleId(id)) {
    throw new Error(`非法模块 id：${String(id)}；必须为小写字母、数字和连字符`)
  }
}

export function setModuleDefinitionId(doc: ReturnType<typeof parseDocument>, id: string): void {
  assertModuleId(id)
  const previous = doc.get('id')
  if (previous === id) return
  if (previous !== undefined) doc.delete('variableGroup')
  doc.set('id', id)
}

export function createModuleStage(directory: string, prefix: string): string {
  const stage = mkdtempSync(toNamespacedPath(join(directory, prefix)))
  return join(directory, basename(stage))
}

export function modulePathExists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined
}

export function moduleDirectoryIdentity(path: string): string | undefined {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!stat) return undefined
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`模块路径不是普通目录：${path}`)
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
}

function checkModulePath(absolute: string): void {
  const parent = dirname(absolute)
  if (parent !== absolute) checkModulePath(parent)
  if (lstatSync(absolute, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`模块路径包含链接：${absolute}`)
}

export function assertNoModuleLinks(path: string): void {
  checkModulePath(resolve(path))
}

export function canonicalModulesRoot(root: string, allowMissing = false): string {
  const absoluteRoot = resolve(root)
  const rootStat = lstatSync(absoluteRoot, { throwIfNoEntry: false })
  if (!rootStat) {
    if (allowMissing) return absoluteRoot
    throw new Error(`预设根不存在：${absoluteRoot}`)
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error(`预设根不是普通目录：${absoluteRoot}`)
  return realpathSync(absoluteRoot)
}

function moduleDirectoryInRoot(canonicalRoot: string, id: string, allowMissing: boolean, enumerated: boolean): string {
  const target = join(canonicalRoot, id)
  const stat = lstatSync(target, { throwIfNoEntry: false })
  if (!stat) {
    if (allowMissing) return target
    throw new Error(`预设 ${id} 不存在`)
  }
  if (stat.isSymbolicLink() || !stat.isDirectory() || dirname(realpathSync(target)) !== canonicalRoot) {
    throw new Error(`预设路径包含链接或越界：${id}`)
  }
  if (enumerated ? process.platform === 'win32' && basename(realpathSync.native(target)) !== id : !readdirSync(canonicalRoot).includes(id)) {
    throw new Error(`预设目录身份不匹配：${id}`)
  }
  return target
}

export function assertModuleDirectoryPath(root: string, id: string, allowMissing = false): string {
  assertModuleId(id)
  return moduleDirectoryInRoot(canonicalModulesRoot(root, allowMissing), id, allowMissing, false)
}

export function listModuleDirectoryPaths(root: string): Array<{ id: string; dir: string } | { id: string; broken: string }> {
  const canonicalRoot = canonicalModulesRoot(root)
  return readdirSync(canonicalRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && isModuleId(entry.name))
    .map(({ name: id }) => {
      try {
        return { id, dir: moduleDirectoryInRoot(canonicalRoot, id, false, true) }
      } catch (error) {
        return { id, broken: String((error as Error).message ?? error) }
      }
    })
}

export function assertModuleDirectory(root: string, id: string, allowMissing = false): string {
  return assertModuleDirectoryPath(root, id, allowMissing)
}

export function assertModuleDefinitionSource(root: string, id: string, allowMissing = false): string {
  const target = assertModuleDirectoryPath(root, id, allowMissing)
  if (allowMissing && !modulePathExists(target)) return target
  const definition = join(target, MODULE_DEFINITION_FILE)
  const fileStat = lstatSync(definition)
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) throw new Error(`预设定义不是普通文件：${id}`)
  const doc = parseDocument(readFileSync(definition, 'utf8'), { logLevel: 'silent' })
  if (doc.errors.length > 0 || !(doc.contents instanceof YAMLMap)) throw new Error(`预设定义无效：${id}`)
  const declared = doc.get('id')
  if (declared !== undefined && declared !== id) throw new Error(`预设定义身份不匹配：${id}`)
  return target
}

export function assertModuleSnapshotSource(root: string, id: string): string {
  return assertModuleDirectoryPath(root, id)
}

export function assertModuleTree(dir: string): void {
  const stat = lstatSync(dir)
  if (stat.isSymbolicLink()) throw new Error(`预设包含链接：${dir}`)
  if (stat.isDirectory()) {
    for (const entry of readdirSync(dir)) assertModuleTree(join(dir, entry))
  } else if (!stat.isFile()) throw new Error(`预设包含特殊文件：${dir}`)
}
