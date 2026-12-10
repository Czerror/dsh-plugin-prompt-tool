import { lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isModuleId } from '../shared/module-ids.ts'
import { assertModuleId, assertModuleTree, canonicalModulesRoot, modulePathExists } from './module-install.ts'
import { directoryVersionOf } from './preview-revision.ts'
import { assertPlain, withModuleLock } from './module-write.ts'

const installStageName = /^\.(.+)\.install-[A-Za-z0-9]{6}$/

function installStages(root: string): Map<string, string[]> {
  const stages = new Map<string, string[]>()
  for (const name of readdirSync(root)) {
    const id = installStageName.exec(name)?.[1]
    if (!isModuleId(id)) continue
    const paths = stages.get(id) ?? []
    paths.push(join(root, name))
    stages.set(id, paths)
  }
  return stages
}

function restoreMissingTarget(root: string, id: string, stages?: readonly string[]): boolean {
  const target = join(root, id)
  if (modulePathExists(target)) return false
  const backups: string[] = []
  for (const stage of stages ?? installStages(root).get(id) ?? []) {
    const stat = lstatSync(stage, { throwIfNoEntry: false })
    if (!stat) continue
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`模块安装暂存路径不是普通目录：${stage}`)
    const backup = join(stage, 'previous')
    const candidate = join(stage, id)
    if (!modulePathExists(backup) || !modulePathExists(candidate)) continue
    assertPlain(candidate, true)
    backups.push(backup)
  }
  if (backups.length === 0) return false
  if (backups.length !== 1) throw new Error(`模块 ${id} 有多个待恢复目录：${backups.join('、')}`)
  const backup = backups[0]!
  assertPlain(backup, true)
  assertModuleTree(backup)
  renameSync(backup, target)
  return true
}

export function recoverModuleInstallations(root: string, warn?: (message: string) => void): ReadonlySet<string> {
  const blocked = new Set<string>()
  const canonical = canonicalModulesRoot(root, true)
  if (!modulePathExists(canonical)) return blocked
  for (const [id, stages] of installStages(canonical)) {
    try {
      if (modulePathExists(join(canonical, id))) continue
      if (withModuleLock(canonical, id, () => restoreMissingTarget(canonical, id, stages))) {
        warn?.(`prompt-tool: 已恢复中断安装前的模块目录：${join(canonical, id)}`)
      }
    } catch (error) {
      blocked.add(id)
      warn?.(`prompt-tool: 模块 ${id} 安装恢复暂缓，保留暂存目录：${String(error)}`)
    }
  }
  return blocked
}

export type ModuleInstallExpectation = string | null

export const leftoverStageWarning = (path: string): string =>
  `prompt-tool: 模块已安装，但暂存目录清理失败：${path}`

export type ModuleInstallOutcome =
  | { state: 'installed'; leftoverStage?: string }
  | { state: 'conflict'; actualVersion: string | null }
  | { state: 'recovery-required'; backupPath: string; cause: unknown }

export interface ModuleInstallOptions {
  root: string
  id: string
  expectedVersion: ModuleInstallExpectation
  build: (candidate: string) => void
  signal?: AbortSignal
  beforeCommit?: () => void
}
export interface ModuleInstallCommitOptions extends ModuleInstallOptions { commit: () => Promise<void> }

function cleanupStage(stage: string): string | undefined {
  try {
    rmSync(stage, { recursive: true, force: true })
    return undefined
  } catch {
    return stage
  }
}

export function installModuleDirectory(options: ModuleInstallCommitOptions): Promise<ModuleInstallOutcome>
export function installModuleDirectory(options: ModuleInstallOptions): ModuleInstallOutcome
export function installModuleDirectory(options: ModuleInstallOptions | ModuleInstallCommitOptions): ModuleInstallOutcome | Promise<ModuleInstallOutcome> {
  const { root, id, expectedVersion, build, signal } = options
  assertModuleId(id)
  mkdirSync(resolve(root), { recursive: true })
  const rootPath = canonicalModulesRoot(resolve(root))
  const target = join(rootPath, id)
  const stage = mkdtempSync(join(rootPath, '.' + id + '.install-'))
  const candidate = join(stage, id)
  let outcome: ModuleInstallOutcome | Promise<ModuleInstallOutcome>
  try {
    mkdirSync(candidate)
    build(candidate)
    const stat = lstatSync(candidate)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('候选不是普通目录：' + candidate)
    outcome = withModuleLock(rootPath, id, () => {
      signal?.throwIfAborted()
      if (expectedVersion === null) restoreMissingTarget(rootPath, id)
      const actualVersion = directoryVersionOf(target)
      if (actualVersion !== expectedVersion) return { state: 'conflict', actualVersion } as const
      options.beforeCommit?.()
      if (expectedVersion === null) {
        if ('commit' in options) throw new Error('状态交接只支持已存在模块的受控更新')
        renameSync(candidate, target)
        return { state: 'installed' } as const
      }
      const backup = join(stage, 'previous')
      renameSync(target, backup)
      try {
        renameSync(candidate, target)
      } catch (error) {
        try {
          renameSync(backup, target)
        } catch (restoreError) {
          return { state: 'recovery-required', backupPath: backup, cause: restoreError } as const
        }
        throw error
      }
      if ('commit' in options) return Promise.resolve().then(options.commit).then(() => ({ state: 'installed' as const }), error => {
        if (error instanceof Error && 'code' in error && error.code === 'unknown-state') return { state: 'recovery-required' as const, backupPath: backup, cause: error }
        try {
          renameSync(target, candidate)
          renameSync(backup, target)
        } catch (restoreError) {
          return { state: 'recovery-required' as const, backupPath: backup, cause: restoreError }
        }
        throw error
      })
      return { state: 'installed' } as const
    })
  } catch (error) {
    cleanupStage(stage)
    throw error
  }
  const finish = (result: ModuleInstallOutcome): ModuleInstallOutcome => {
    if (result.state === 'recovery-required') return result
    const leftoverStage = cleanupStage(stage)
    return result.state === 'installed' && leftoverStage !== undefined ? { state: 'installed', leftoverStage } : result
  }
  if (outcome instanceof Promise) return outcome.then(finish, error => { cleanupStage(stage); throw error })
  return finish(outcome)
}
