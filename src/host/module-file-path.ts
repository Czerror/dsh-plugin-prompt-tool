import { mkdirSync } from 'node:fs'
import { basename, join, posix } from 'node:path'
import { assertSafeRelativePath } from '../shared/asset-path.ts'
import { resolveRealWithin } from '../../engine/path-safety.mjs'
import { assertNoModuleLinks, modulePathExists } from './module-install.ts'
import { findModuleDir, packageModulesDir } from './module-dirs.ts'

import { MODULE_DEFINITION_FILE, RULES_DIR, isRulesSwapStage } from './paths.ts'

export function assertModuleAssetReference(path: string, field: 'composition' | 'templateFile'): void {
  const root = posix.normalize(path.replaceAll('\\', '/')).split('/')[0]!.split(':')[0]!.replace(/[. ]+$/, '').toLowerCase()
  if (root === MODULE_DEFINITION_FILE || root === RULES_DIR || isRulesSwapStage(root)) {
    throw new Error(field + ' 不能引用模块交换定义或本地提交文件，请使用独立资产')
  }
}

type ModuleFileRoot = 'assets' | 'data'

interface ModuleFilePathOptions {
  allowRootMemory?: boolean
}

interface ModuleFilePath {
  path: string
  file: string
}

export function moduleFilePath(
  moduleDir: string, path: string, roots: readonly ModuleFileRoot[], options: ModuleFilePathOptions = {},
): ModuleFilePath {
  if (typeof path !== 'string' || path.length === 0) throw new Error('模块文件路径必须是非空字符串')
  assertSafeRelativePath(path)
  const rootMemory = options.allowRootMemory === true && path === 'memory.md'
  const first = path.split('/')[0]!
  if (!rootMemory && !roots.includes(first as ModuleFileRoot)) {
    const allowed = [...(options.allowRootMemory === true ? ['memory.md'] : []), ...roots.map((root) => root + '/')]
    throw new Error(`模块文件路径只能位于 ${allowed.join('、')}：${path}`)
  }
  return { path, file: join(moduleDir, ...path.split('/')) }
}

export function resolveModuleFilePath(
  moduleDir: string, path: string, roots: readonly ModuleFileRoot[], options: ModuleFilePathOptions = {},
): string {
  const { file } = moduleFilePath(moduleDir, path, roots, options)
  assertNoModuleLinks(file)
  return resolveRealWithin(file, [moduleDir], '模块文件路径')
}

export function resolveModuleReadPath(
  moduleDir: string, path: string, roots: readonly ModuleFileRoot[], options: ModuleFilePathOptions = {},
  dependOn?: (file: string) => void,
): string {
  const { file } = moduleFilePath(moduleDir, path, roots, options)
  assertNoModuleLinks(file)
  dependOn?.(file)
  if (modulePathExists(file)) return resolveModuleFilePath(moduleDir, path, roots, options)
  if (path === 'assets' || path.startsWith('assets/')) {
    const builtin = findModuleDir(packageModulesDir(), basename(moduleDir))
    if (builtin !== undefined) {
      const fallback = moduleFilePath(builtin, path, roots, options).file
      assertNoModuleLinks(fallback)
      dependOn?.(fallback)
      if (modulePathExists(fallback)) return resolveModuleFilePath(builtin, path, roots, options)
    }
  }
  return file
}

export function ensureDataDirectory(moduleDir: string): string {
  const dir = join(moduleDir, 'data')
  assertNoModuleLinks(dir)
  if (!modulePathExists(dir)) mkdirSync(dir)
  assertNoModuleLinks(dir)
  return resolveRealWithin(dir, [moduleDir], '模块数据目录')
}
