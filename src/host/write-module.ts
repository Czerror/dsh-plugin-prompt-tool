/** 模块完整定义校验与隔离安装候选。 */
import { cpSync, existsSync, lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { parseDocument } from 'yaml'
import { MODULE_DEFINITION_FILE, modulesDir } from './paths.ts'
import { assertModuleDirectory, assertModuleId, assertModuleTree, setModuleDefinitionId } from './module-install.ts'
import { validateCustomTools } from './custom-tools.ts'
import { assertCompositionArray } from './module-composition.ts'
import { findModuleDir, packageModulesDir, resolveModuleDir } from './module-dirs.ts'
import { renderComposition } from './module-params.ts'
import type { ModuleSpec } from './module-spec.ts'
import { loadModuleDefinition, loadValidatedModuleDefinition, materializeModuleDocument, readModuleDefinitionExport } from './module-slices.ts'
import type { ModuleDefinitionSnapshot } from './module-slices.ts'
import { ModuleWriteError, withModuleLock } from './module-write.ts'
import { atomicWriteTextFile } from './text-file.ts'
import { directoryVersionOf } from './preview-revision.ts'
import { installModuleDirectory, leftoverStageWarning } from './module-install-transaction.ts'

export const LEGACY_ARTIFACTS = ['configs', 'rules.yml', 'agent.cordis.yml', 'custom-tools', 'subagent-tools', 'triggers.yml']

export interface WriteModuleOptions {
  modulesRoot: string
  moduleId: string
  targetModuleId?: string
  sourceDir?: string
  agentsInstructionText?: string
  warn?: (message: string) => void
}

function validateModule(snapshot: ModuleDefinitionSnapshot, warn?: (message: string) => void, read?: (file: string, encoding: 'utf8') => string): void {
  const spec = { ...snapshot.source, id: snapshot.source.id ?? basename(snapshot.dir),
    rules: snapshot.rules, configOrder: snapshot.configOrder, variables: snapshot.variables, variablesEnabled: snapshot.variablesEnabled } as unknown as ModuleSpec
  assertCompositionArray(renderComposition(spec, {}, snapshot.dir, read), spec)
  if (spec.customTools !== undefined && !Array.isArray(spec.customTools)) throw new TypeError('customTools must be an array')
  const toolErrors = validateCustomTools(spec.customTools ?? [])
  if (toolErrors.length > 0) throw new Error(`invalid customTools: ${toolErrors.join('; ')}`)
  if (Array.isArray(spec.meta?.stWarnings)) for (const warning of spec.meta.stWarnings) {
    if (typeof warning === 'string') warn?.(`prompt-tool: ST 导入兼容提示：${warning}`)
  }
}

function removeLegacyArtifacts(directory: string): void {
  for (const name of LEGACY_ARTIFACTS) rmSync(join(directory, name), { recursive: true, force: true })
}

/** 只有明确传入的非空内容才更新指令文件；空值保留原文件，规则正文由具名切片保存。 */
function writeContentAssets(directory: string, agentsText?: string): void {
  const path = join(directory, 'agents.md')
  if (typeof agentsText !== 'string' || agentsText.trim().length === 0) return
  if (existsSync(path) && readFileSync(path, 'utf8') === agentsText) return
  atomicWriteTextFile(path, agentsText)
}

/**
 * 把 source 的模块资产复制到已存在的空候选目录，并完成定义身份、内容资产、完整性校验与切片。
 * 候选目录由调用方创建（安装事务或 stage）；helper 不做目录交换。
 */
export function buildModuleCandidate(
  candidate: string,
  source: string,
  targetId: string,
  agentsText?: string,
  options: { validate?: boolean; checkSource?: (snapshot: ModuleDefinitionSnapshot) => void } = {},
): void {
  const builtin = findModuleDir(packageModulesDir(), basename(source))
  const isBuiltin = builtin !== undefined && resolve(source) === resolve(builtin)
  const renamed = targetId !== basename(source)
  const includesAsset = (name: string): boolean => {
    const root = name.toLowerCase()
    return root !== MODULE_DEFINITION_FILE && root !== 'rules' && !LEGACY_ARTIFACTS.includes(root)
  }
  const copyAssets = (): void => {
    if (renamed) copyBuiltinModuleAssets(candidate, basename(source))
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      if (!includesAsset(entry.name)) continue
      const path = join(source, entry.name)
      assertModuleTree(path)
      cpSync(path, join(candidate, entry.name), { recursive: entry.isDirectory(), force: true })
    }
  }
  let doc: ModuleDefinitionSnapshot['doc']
  if (isBuiltin) {
    const file = join(source, MODULE_DEFINITION_FILE)
    const before = renamed ? lstatSync(file, { bigint: true }) : undefined
    const assets = renamed ? directoryVersionOf(source, includesAsset) : undefined
    const snapshot = loadValidatedModuleDefinition(source)
    options.checkSource?.(snapshot)
    doc = snapshot.doc
    if (before) {
      copyAssets()
      const after = lstatSync(file, { bigint: true })
      if (directoryVersionOf(source, includesAsset) !== assets || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs
        || before.mtimeNs !== after.mtimeNs || after.isSymbolicLink()) throw new Error('复制期间模块定义或附件发生变化')
    }
  } else doc = withModuleLock(dirname(source), basename(source), () => {
    options.checkSource?.(loadModuleDefinition(source))
    const before = directoryVersionOf(source, includesAsset)
    if (before === null) throw new Error('复制来源模块不存在')
    const definition = readModuleDefinitionExport(source)
    copyAssets()
    if (directoryVersionOf(source, includesAsset) !== before || readModuleDefinitionExport(source).revision !== definition.revision) {
      throw new Error('复制期间模块定义或附件发生变化')
    }
    return parseDocument(definition.text, { logLevel: 'silent' })
  })
  finalizeModuleCandidate(candidate, targetId, doc, agentsText, { ...options, builtinSource: isBuiltin ? builtin : undefined })
}

/** 改名后不再共享原 ID 的内置资产；先补包内快照，再由用户文件覆盖。 */
function copyBuiltinModuleAssets(candidate: string, sourceId: string): void {
  const builtin = findModuleDir(packageModulesDir(), sourceId)
  if (builtin === undefined || !existsSync(join(builtin, 'assets'))) return
  const assets = join(builtin, 'assets')
  assertModuleTree(assets)
  cpSync(assets, join(candidate, 'assets'), { recursive: true })
}

/**
 * 候选资产已就绪，统一完成模块身份、内容资产、完整校验与切片。
 */
export function finalizeModuleCandidate(
  candidate: string,
  targetId: string,
  doc: ModuleDefinitionSnapshot['doc'],
  agentsText?: string,
  options: { validate?: boolean; builtinSource?: string } = {},
): void {
  setModuleDefinitionId(doc, targetId)
  writeContentAssets(candidate, agentsText)
  // 复制现有用户模块时沿用旧语义：只保证可读与切片重建，不额外用组合/customTools 校验拒绝复制。
  materializeModuleDocument(candidate, doc, options.validate === false ? undefined
    : (snapshot, read) => validateModule(snapshot, undefined, read), options.builtinSource)
  atomicWriteTextFile(join(candidate, MODULE_DEFINITION_FILE), doc.toString())
}

/** 原地调用只更新内容资产和清理旧产物；安装与复制经候选目录交换。 */
export function writeModule(options: WriteModuleOptions): string {
  const allowed = ['modulesRoot', 'moduleId', 'targetModuleId', 'sourceDir', 'agentsInstructionText', 'warn']
  const unknown = Object.keys(options).filter(key => !allowed.includes(key))
  if (unknown.length > 0) throw new TypeError(`writeModule 收到未知选项：${unknown.join('、')}；只接受 ${allowed.join('、')}`)
  const root = options.modulesRoot.trim().length > 0 ? options.modulesRoot : modulesDir()
  assertModuleId(options.moduleId)
  const targetId = options.targetModuleId ?? options.moduleId
  assertModuleId(targetId)
  const source = options.sourceDir ?? resolveModuleDir(options.moduleId, root)
  const target = assertModuleDirectory(root, targetId, true)
  const targetVersion = directoryVersionOf(target)
  if (resolve(source) === resolve(target)) {
    validateModule(loadModuleDefinition(target), options.warn)
    withModuleLock(root, targetId, () => {
      assertModuleDirectory(root, targetId)
      writeContentAssets(target, options.agentsInstructionText)
      removeLegacyArtifacts(target)
    })
    return target
  }
  const result = installModuleDirectory({
    root,
    id: targetId,
    expectedVersion: targetVersion,
    build: (candidate) => buildModuleCandidate(candidate, source, targetId, options.agentsInstructionText,
      { checkSource: snapshot => validateModule(snapshot, options.warn) }),
  })
  if (result.state === 'conflict') throw new ModuleWriteError('模块安装期间目标已变化，未覆盖', 409, 'rules-conflict')
  if (result.state === 'recovery-required') {
    throw new Error(`模块安装失败且恢复失败；原目录保留在 ${result.backupPath}: ${String(result.cause)}`)
  }
  if (result.leftoverStage !== undefined) {
    options.warn?.(leftoverStageWarning(result.leftoverStage))
  }
  return target
}
