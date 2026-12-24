import { cpSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { isModuleId } from '../shared/module-ids.ts'
import { assertModuleId, assertModuleTree, canonicalModulesRoot, createModuleStage, modulePathExists } from './module-install.ts'
import { directoryVersionOf } from './preview-revision.ts'
import { rulesConflict, assertPlain, ModuleWriteError, withModuleLock } from './module-write.ts'
import { isRulesSwapStage, RULES_DIR } from './paths.ts'

const installStageName = /^\.(.+)\.install-[A-Za-z0-9]{6}$/
const installBackup = (stage: string, id: string) => join(stage, id === 'previous' ? '.previous' : 'previous')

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
    const backup = installBackup(stage, id)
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

type ModuleInstallExpectation = string | null

export const leftoverStageWarning = (path: string): string =>
  `prompt-tool: 模块已安装，但暂存目录清理失败：${path}`

export type ModuleInstallOutcome =
  | { state: 'installed'; leftoverStage?: string }
  | { state: 'conflict'; actualVersion: string | null }
  | { state: 'recovery-required'; backupPath: string; cause: unknown }

interface ModuleInstallOptions {
  root: string
  id: string
  expectedVersion: ModuleInstallExpectation
  build: (candidate: string) => void
  signal?: AbortSignal
  beforeCommit?: () => void
}
interface ModuleInstallCommitOptions extends ModuleInstallOptions { commit: () => Promise<void> }

function cleanupStage(stage: string): string | undefined {
  try {
    rmSync(stage, { recursive: true, force: true })
    return undefined
  } catch {
    return stage
  }
}

export function recoverMissingRules(dir: string, validate: (backup: string) => void): boolean {
  const rules = join(dir, RULES_DIR)
  if (modulePathExists(rules)) return false
  const backups: string[] = []
  for (const name of readdirSync(dir).filter(isRulesSwapStage)) {
    const stage = join(dir, name)
    assertPlain(stage, true)
    const previous = join(stage, 'previous')
    if (!modulePathExists(previous)) continue
    assertPlain(join(stage, RULES_DIR), true)
    backups.push(previous)
  }
  if (!backups.length) return false
  if (backups.length !== 1) throw new ModuleWriteError('存在多个规则交换备份，无法确定恢复来源', 500)
  const previous = backups[0]!
  const stage = dirname(previous)
  assertPlain(previous, true)
  assertModuleTree(stage)
  validate(previous)
  if (modulePathExists(rules)) return false
  renameSync(previous, rules)
  if (readdirSync(stage).every(name => name === RULES_DIR)) cleanupStage(stage)
  return true
}

function replaceDirectory(target: string, candidate: string, backup: string) {
  renameSync(target, backup)
  try {
    renameSync(candidate, target)
  } catch (error) {
    try {
      renameSync(backup, target)
    } catch (cause) {
      return { state: 'recovery-required', backupPath: backup, cause } as const
    }
    throw error
  }
}

export function swapModuleRules(dir: string, apply: (stage: string) => void, verify: () => void): void {
  const rules = join(dir, RULES_DIR)
  assertPlain(rules, true)
  const rulesVersion = () => directoryVersionOf(dir, name => name.toLowerCase() === RULES_DIR)
  const version = rulesVersion()
  const stage = createModuleStage(dir, '.rules-swap-')
  const candidate = join(stage, RULES_DIR)
  const backup = join(stage, 'previous')
  let recovery
  try {
    cpSync(rules, candidate, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true })
    assertModuleTree(candidate)
    apply(stage)
    if (rulesVersion() !== version) throw rulesConflict('规则目录已变化，请重新读取')
    verify()
    recovery = replaceDirectory(rules, candidate, backup)
    if (recovery) throw new ModuleWriteError('规则恢复失败，原目录保留在 ' + recovery.backupPath, 500)
  } finally {
    if (!recovery) cleanupStage(stage)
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
  const stage = createModuleStage(rootPath, '.' + id + '.install-')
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
      const backup = installBackup(stage, id)
      const recovery = replaceDirectory(target, candidate, backup)
      if (recovery) return recovery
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
