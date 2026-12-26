import { lstatSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { modulesDir, packageDirectory } from './paths.ts'
import { assertModuleDirectoryPath, assertModuleId, modulePathExists } from './module-install.ts'

export function moduleDirExists(root: string, id: string): boolean {
  assertModuleId(id)
  const info = lstatSync(join(root, id), { throwIfNoEntry: false })
  return info?.isDirectory() === true && !info.isSymbolicLink()
}

export const packageModulesDir = () => packageDirectory('modules')

export function userModulesDir(): string {
  return modulesDir()
}

export function findModuleDir(scanDir: string, template: string): string | undefined {
  const exact = assertModuleDirectoryPath(scanDir, template, true)
  return modulePathExists(exact) ? exact : undefined
}

export function resolveModuleDir(template: string, moduleRoot = userModulesDir()): string {
  return assertModuleDirectoryPath(moduleRoot, template)
}

export function isEditableModuleDir(dir: string, moduleRoot = userModulesDir()): boolean {
  const root = resolve(moduleRoot)
  const target = resolve(dir)
  return target !== root && target.startsWith(root + sep)
}
