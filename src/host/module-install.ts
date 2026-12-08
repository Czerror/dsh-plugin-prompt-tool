import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { parseDocument, YAMLMap } from 'yaml'
import { MODULE_DEFINITION_FILE } from './paths.ts'
import { isModuleId } from '../shared/module-ids.ts'

export function assertModuleId(id: unknown): asserts id is string {
  if (!isModuleId(id)) {
    throw new Error(`非法模块 id：${String(id)}；必须为小写字母、数字和连字符`)
  }
}

/** 规则模板路径相对模块根，复制目录无需重写路径或用户正文。 */
export function setModuleDefinitionId(doc: ReturnType<typeof parseDocument>, id: string): void {
  assertModuleId(id)
  const previous = doc.get('id')
  if (previous === id) return
  doc.set('id', id)
}

/** ENOENT 才表示不存在；权限、占用与读取失败继续传播。 */
export function modulePathExists(path: string): boolean {
  try { lstatSync(path); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/** 目录被另一个同名模块替换时，即使内容相同也必须重新读取。 */
export function moduleDirectoryIdentity(path: string): string | undefined {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!stat) return undefined
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`模块路径不是普通目录：${path}`)
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
}

/** 检查祖先和目标，拒绝经 junction 或单文件链接访问模块资产。 */
export function assertNoModuleLinks(path: string): void {
  const absolute = resolve(path), parent = dirname(absolute)
  if (parent !== absolute) assertNoModuleLinks(parent)
  if (modulePathExists(absolute) && lstatSync(absolute).isSymbolicLink()) throw new Error(`模块路径包含链接：${absolute}`)
}

export function canonicalModulesRoot(root: string, allowMissing = false): string {
  const absoluteRoot = resolve(root)
  if (!modulePathExists(absoluteRoot)) {
    if (allowMissing) return absoluteRoot
    throw new Error(`预设根不存在：${absoluteRoot}`)
  }
  const rootStat = lstatSync(absoluteRoot)
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error(`预设根不是普通目录：${absoluteRoot}`)
  return realpathSync(absoluteRoot)
}

function moduleDirectoryInRoot(canonicalRoot: string, id: string, allowMissing: boolean, enumerated: boolean): string {
  const target = join(canonicalRoot, id)
  if (!modulePathExists(target)) {
    if (allowMissing) return target
    throw new Error(`预设 ${id} 不存在`)
  }
  const stat = lstatSync(target)
  if (stat.isSymbolicLink() || !stat.isDirectory() || dirname(realpathSync(target)) !== canonicalRoot) {
    throw new Error(`预设路径包含链接或越界：${id}`)
  }
  // 目录身份以真实名称为准，不能通过大小写不敏感的路径查找接受别名。
  if (enumerated ? process.platform === 'win32' && basename(realpathSync.native(target)) !== id : !readdirSync(canonicalRoot).includes(id)) {
    throw new Error(`预设目录身份不匹配：${id}`)
  }
  return target
}

export function assertModuleDirectoryPath(root: string, id: string, allowMissing = false): string {
  assertModuleId(id)
  return moduleDirectoryInRoot(canonicalModulesRoot(root, allowMissing), id, allowMissing, false)
}

/** 批量读取的名称来自同一次枚举；每个路径仍确认普通目录与根内身份。 */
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

/** 已安装模块的路径身份；提交内容由读取者校验。 */
export function assertModuleDirectory(root: string, id: string, allowMissing = false): string {
  return assertModuleDirectoryPath(root, id, allowMissing)
}

/** 完整定义的交换来源只在安装、迁移、导入等入口验证。 */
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

/** 派生快照允许当前代暂时损坏；目录身份仍须可信。 */
export function assertModuleSnapshotSource(root: string, id: string): string {
  return assertModuleDirectoryPath(root, id)
}

/** 复制和物化只接受自有普通文件；不跟随任意层级链接读取根外数据。 */
export function assertModuleTree(dir: string): void {
  const stat = lstatSync(dir)
  if (stat.isSymbolicLink()) throw new Error(`预设包含链接：${dir}`)
  if (stat.isDirectory()) {
    for (const entry of readdirSync(dir)) assertModuleTree(join(dir, entry))
  } else if (!stat.isFile()) throw new Error(`预设包含特殊文件：${dir}`)
}
