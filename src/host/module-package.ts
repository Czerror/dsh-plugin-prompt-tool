import { createHash } from 'node:crypto'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, posix } from 'node:path'
import { parseDocument } from 'yaml'
import type { AssetFile, AssetImportRequest, AssetSummary, ModuleExportRequest, ModuleExportResult } from '../shared/asset-transfer.ts'
import { MAX_ASSET_BYTES, MAX_ASSET_FILES, packZip, unpackZip } from './asset-archive.ts'
import { assertSafeRelativePath } from '../shared/asset-path.ts'
import { decodeAssetFile, normalizeAssetFiles, prepareImport, assetSourceDigest } from './import-source.ts'
import { directoryVersionOf, computePreviewRevision } from './preview-revision.ts'
import { findModuleDir, packageModulesDir, resolveModuleDir, packageEngineDir } from './module-dirs.ts'
import { invalidateModuleSpec, type ModuleSpec } from './module-spec.ts'
import { MODULE_DEFINITION_FILE } from './paths.ts'
import { validateCustomTools } from './custom-tools.ts'
import { assertShareableMemories } from './legacy-export.ts'
import { LEGACY_ARTIFACTS, finalizeModuleCandidate } from './write-module.ts'
import { installModuleDirectory } from './module-install-transaction.ts'
import { assertModuleId, assertModuleTree, assertModuleDirectory, canonicalModulesRoot, moduleDirectoryIdentity, modulePathExists } from './module-install.ts'
import { ruleInjections } from './rule-content.ts'
import { createTargetQueue } from '../shared/target-queue.ts'
import { readModuleDefinitionExport, validateModuleDefinitionDocument, validateModuleDefinitionText } from './module-slices.ts'

const MANIFEST = 'prompt-tool-package.json'
const PACKAGE_VERSION = 1
const STORAGE_VERSION = 6
const sha = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex')
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

export class AssetTransferError extends Error {
  readonly code: string
  constructor(code: string, message: string) { super(message); this.code = code }
}

function stale(): never { throw new AssetTransferError('module-preview-stale', '预览已过期，请重新预览后再导入') }

export function assertTransferId(id: string): void {
  assertModuleId(id)
  if (id.length > 128) throw new Error('预设 id 过长')
}

function ownedFile(path: string): boolean {
  const root = path.split('/')[0]!
  if (root.startsWith('.') || ['configs', 'custom-tools', 'subagent-tools', 'skills'].includes(root)) return false
  if (path === 'variables.yml' || path === MANIFEST) return false
  return path === 'agents.md' || !/^(?:AGENTS|CLAUDE)(?:\.local)?\.md$/i.test(basename(path))
}

function shareableFile(path: string): boolean {
  const root = path.split('/')[0]!.toLowerCase()
  return !['rules', 'rules.yml', 'agent.cordis.yml', 'triggers.yml', 'memory.md', 'data'].includes(root) && ownedFile(path)
}

function isRuntimeArtifact(path: string): boolean {
  const root = path.split('/')[0]!.toLowerCase()
  return root === 'rules' || LEGACY_ARTIFACTS.includes(root)
}

type PackageFile = { path: string; bytes: Buffer }
function packageTemplate(files: readonly PackageFile[], missing?: Set<string>): (file: unknown) => unknown {
  const entries = new Map(files.map(file => [file.path, file.bytes]))
  return (file: unknown): unknown => {
    if (file === undefined || file === '') return undefined
    if (typeof file !== 'string') throw new Error('templateFile 必须是字符串')
    const path = posix.normalize(file)
    if (file.includes('\\') || file.includes(':') || posix.isAbsolute(path) || path === '..' || path.startsWith('../')
      || path === 'rules' || path.startsWith('rules/')) throw new Error('非法或外部模板资源：' + file)
    assertSafeRelativePath(path)
    const bytes = entries.get(path)
    if (bytes === undefined) {
      if (missing) { missing.add('缺失资源：' + path); return undefined }
      throw new Error('缺失模板资源：' + path)
    }
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (/\.json$/i.test(path)) { const value: unknown = JSON.parse(raw); return typeof value === 'string' ? { text: value } : value }
    if (/\.ya?ml$/i.test(path)) {
      const doc = parseDocument(raw, { logLevel: 'silent' })
      if (doc.errors.length > 0) throw new Error('模板 YAML 无效：' + path)
      const value: unknown = doc.toJS()
      return typeof value === 'string' ? { text: value } : value
    }
    return { text: raw }
  }
}

function validatePackageDefinition(directory: string, text: string, files: readonly PackageFile[], missing?: Set<string>) {
  const snapshot = validateModuleDefinitionText(directory, text, { loadTemplate: packageTemplate(files, missing) })
  validatePackageSpec(snapshot.source as unknown as ModuleSpec)
  return snapshot
}

function validatePackageSpec(spec: ModuleSpec): void {
  if (spec.customTools !== undefined) {
    if (!Array.isArray(spec.customTools)) throw new Error('customTools 必须是数组')
    const errors = validateCustomTools(spec.customTools)
    if (errors.length > 0) throw new Error(errors.join('\n'))
  }
}

export async function expandModuleSource(input: AssetFile[]): Promise<AssetFile[]> {
  let files = input
  if (files.length === 1 && /\.zip$/i.test(files[0]!.path)) files = await unpackZip(decodeAssetFile(files[0]!))
  files = normalizeAssetFiles(files)
  const first = files[0]?.path.split('/')[0]
  if (first !== undefined && files.every((file) => file.path.startsWith(first + '/'))) {
    files = files.map((file) => ({ ...file, path: file.path.slice(first.length + 1) }))
  }
  const seen = new Set<string>()
  let size = 0
  for (const file of files) {
    assertSafeRelativePath(file.path)
    const key = file.path.normalize('NFC').toLowerCase()
    if (seen.has(key)) throw new Error(`重复资源路径：${file.path}`)
    seen.add(key)
    size += decodeAssetFile(file).length
    if (size > MAX_ASSET_BYTES || files.length > MAX_ASSET_FILES) throw new Error('资源包超过大小或数量上限')
    if (file.path !== MANIFEST && !ownedFile(file.path)) throw new Error(`资源不属于预设交换范围：${file.path}`)
  }
  const manifest = files.find((file) => file.path === MANIFEST)
  if (manifest !== undefined) {
    const value: unknown = JSON.parse(decodeAssetFile(manifest).toString('utf8'))
    if (!isRecord(value) || value.version !== PACKAGE_VERSION || value.definition !== MODULE_DEFINITION_FILE || !isRecord(value.files)) throw new Error(`包清单必须声明 definition: ${MODULE_DEFINITION_FILE}`)
    if (isRecord(value.requires) && typeof value.requires.renderVersion === 'number' && value.requires.renderVersion > STORAGE_VERSION) throw new Error('模块包需要较新的 Prompt Tool')
    const entries = files.filter((file) => file !== manifest)
    if (Object.keys(value.files).length !== entries.length) throw new Error('包清单与文件集合不一致')
    for (const file of entries) if (value.files[file.path] !== sha(decodeAssetFile(file))) throw new Error(`包文件摘要不符：${file.path}`)
    files = entries
  }
  return files
}

function targetId(root: string, wanted: string, request: AssetImportRequest): string {
  assertTransferId(wanted)
  if (request.targetId !== undefined || request.overwrite) return wanted
  let id = wanted
  for (let n = 1; existsSync(join(root, id)); n++) id = `${wanted}-copy${n === 1 ? '' : '-' + n}`
  return id
}

type ReadyImport = Extract<ReturnType<typeof prepareImport>, { state: 'ready' }>
type ReadyModuleImport = {
  prepared: ReadyImport
  summary: AssetSummary
  sourceDigest: string
  previewRevision: string
}

function revisionOf(sourceDigest: string, request: AssetImportRequest, id: string, targetVersion: string | null, root: string, builtinFiles: readonly PackageFile[]): string {
  return computePreviewRevision({
    files: [{ path: 'source', content: sourceDigest }, { path: 'choices', content: JSON.stringify([id, request.targetName ?? '', request.overwrite === true, request.sourceKind ?? null]) },
      { path: 'builtin-assets', content: JSON.stringify(builtinFiles.map(file => [file.path, sha(file.bytes)])) }],
    ...(request.promptOrderCharacterId === undefined ? {} : { orderCharacterId: request.promptOrderCharacterId }),
    converter: 'asset-import/1',
    target: { kind: 'module-package', targetId: id, targetVersion, ownerModule: root },
  })
}

export function moduleImportPreview(root: string, files: AssetFile[], request: AssetImportRequest): ReadyModuleImport | Exclude<ReturnType<typeof prepareImport>, { state: 'ready' }> {
  const normalized = normalizeAssetFiles(files)
  const prepared = prepareImport(normalized.filter(file => !isRuntimeArtifact(file.path)), 'preset', { ...request, targetId: undefined, targetName: undefined })
  if (prepared.state !== 'ready') return prepared
  const builtinFiles = builtinAssets(prepared.spec.id)
  const provided = prepared.files.map(file => ({ path: file.path, bytes: decodeAssetFile(file) }))
  const snapshot = validateModuleDefinitionDocument(join(root, prepared.spec.id), prepared.doc, prepared.yaml,
    { loadTemplate: packageTemplate(withBuiltinAssets(provided, builtinFiles)) })
  validatePackageSpec(snapshot.source as unknown as ModuleSpec)
  const id = targetId(root, request.targetId ?? prepared.spec.id, request)
  const installedFiles = id !== prepared.spec.id ? withBuiltinAssets(provided, builtinFiles) : provided
  prepared.files = installedFiles.map(file => ({ path: file.path, content: file.bytes.toString('base64'), encoding: 'base64' }))
  const target = assertModuleDirectory(root, id, true)
  const version = directoryVersionOf(target)
  const sourceDigest = assetSourceDigest(normalized)
  const previewRevision = revisionOf(sourceDigest, request, id, version, root, builtinFiles)
  return {
    prepared, sourceDigest, previewRevision,
    summary: { sourceName: prepared.sourceName, kind: prepared.kind, targetId: id, targetName: request.targetName ?? prepared.spec.name,
      exists: version !== null, files: installedFiles.map((file) => ({ path: file.path, bytes: file.bytes.length })),
      configCount: prepared.spec.rules?.length ?? 0, warnings: [] },
  }
}

const installs = createTargetQueue()
type ModulePackageInstallOptions = { preserveAssets?: boolean; signal?: AbortSignal; beforeCommit?: () => void; commit?: () => Promise<void> }
export async function installModulePackage(root: string, input: AssetFile[] | ReadyModuleImport, request: AssetImportRequest, options: ModulePackageInstallOptions = {}): Promise<{ id: string; backupPath?: string }> {
  options.signal?.throwIfAborted()
  root = canonicalModulesRoot(root, true)
  const preview = Array.isArray(input) ? moduleImportPreview(root, input, request) : input
  if (!('prepared' in preview)) throw new Error('请先完成来源和顺序组选择')
  const chainKey = join(root, preview.summary.targetId)
  return installs.run(chainKey, async () => {
    options.signal?.throwIfAborted()
    const id = targetId(root, request.targetId ?? preview.prepared.spec.id, request)
    const target = assertModuleDirectory(root, id, true)
    const version = directoryVersionOf(target)
    if (request.expectedPreviewRevision !== preview.previewRevision
      || request.expectedPreviewRevision !== revisionOf(preview.sourceDigest, request, id, version, root, builtinAssets(preview.prepared.spec.id))
      || request.expectedSourceDigest !== preview.sourceDigest) stale()
    const exists = version !== null
    if (exists && request.overwrite !== true) throw new Error('目标已存在，请明确选择更新或另存')
    const outcome = await installModuleDirectory({
      root,
      id,
      expectedVersion: version,
      signal: options.signal,
      beforeCommit: options.beforeCommit,
      ...(options.commit ? { commit: options.commit } : {}),
      build: (candidate) => {
        if (exists) {
          const preserveTree = options.preserveAssets || preview.prepared.kind === 'st-character' || preview.prepared.kind === 'native-character'
          for (const entry of readdirSync(target)) {
            if (entry.toLowerCase() === MODULE_DEFINITION_FILE || isRuntimeArtifact(entry)) continue
            if (!preserveTree && entry !== 'data') continue
            const path = join(target, entry)
            assertModuleTree(path)
            cpSync(path, join(candidate, entry), { recursive: true })
          }
        }
        for (const file of preview.prepared.files.filter((file) => file.path !== MANIFEST && file.path !== MODULE_DEFINITION_FILE)) {
          const path = join(candidate, assertSafeRelativePath(file.path))
          mkdirSync(dirname(path), { recursive: true })
          if (file.path === 'memory.md' && existsSync(path)) continue
          if (file.path.startsWith('data/') && existsSync(path)) continue
          writeFileSync(path, decodeAssetFile(file))
        }
        const doc = preview.prepared.doc.clone()
        doc.set('name', preview.summary.targetName)
        finalizeModuleCandidate(candidate, id, doc)
      },
    })
    if (outcome.state === 'conflict') stale()
    if (outcome.state === 'recovery-required') {
      throw new AssetTransferError('module-recovery-required', `安装或状态提交结果无法确认，当前目录与原目录备份均已保留；请停止重试，重新打开持久状态并核对绑定身份后恢复匹配目录。原目录备份：${outcome.backupPath}`)
    }
    invalidateModuleSpec(target)
    return outcome.leftoverStage === undefined ? { id } : { id, backupPath: outcome.leftoverStage }
  })
}

function collectFiles(dir: string, assetsOnly = false): PackageFile[] {
  const files: PackageFile[] = []
  const seen = new Set<string>()
  let total = 0
  const walk = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (prefix === '' && (assetsOnly ? entry.name !== 'assets' : entry.name.toLowerCase() === MODULE_DEFINITION_FILE)) continue
      if (!shareableFile(prefix + entry.name)) continue
      const path = assertSafeRelativePath(prefix + entry.name)
      const key = path.normalize('NFC').toLowerCase()
      if (seen.has(key)) throw new Error(`导出路径大小写或规范化冲突：${path}`)
      seen.add(key)
      if (entry.isSymbolicLink()) throw new Error(`不能导出链接：${path}`)
      const absolute = join(current, entry.name)
      if (entry.isDirectory()) { walk(absolute, path + '/'); continue }
      const stat = lstatSync(absolute)
      if (!stat.isFile()) throw new Error(`不能导出特殊文件：${path}`)
      total += stat.size
      if (total > MAX_ASSET_BYTES || files.length >= MAX_ASSET_FILES) throw new Error('导出超过大小或数量上限')
      const bytes = readFileSync(absolute)
      if (bytes.length !== stat.size) throw new Error('导出期间文件发生变化')
      files.push({ path, bytes })
    }
  }
  walk(dir, '')
  return files
}

function builtinAssets(id: string): PackageFile[] {
  const builtin = findModuleDir(packageModulesDir(), id)
  return builtin === undefined ? [] : collectFiles(builtin, true)
}

function withBuiltinAssets(files: readonly PackageFile[], builtin: readonly PackageFile[]): PackageFile[] {
  const entries = new Map(builtin.map(file => [file.path, file]))
  for (const file of files) entries.set(file.path, file)
  const merged = [...entries.values()]
  normalizeAssetFiles(merged.map(file => ({ path: file.path, content: file.bytes.toString('base64'), encoding: 'base64' })))
  return merged
}

function dependencyErrors(files: PackageFile[], spec: ModuleSpec): string[] {
  const paths = new Set(files.map((file) => file.path))
  const errors = new Set<string>()
  const check = (ref: string, from: string): void => {
    const rel = posix.normalize(posix.join(posix.dirname(from), ref))
    if (rel.startsWith('../') || posix.isAbsolute(rel) || ref.includes(':')) errors.add(`外部资源：${ref}`)
    else if (!paths.has(rel)) errors.add(`缺失资源：${rel}`)
  }
  for (const { config } of ruleInjections(spec.rules)) {
    if (typeof config.templateFile === 'string') {
      check(config.templateFile, MODULE_DEFINITION_FILE)
    }
  }
  if (!Array.isArray(spec.modules) && typeof spec.composition === 'string') {
    let raw = spec.composition
    if (raw.startsWith('./')) {
      check(raw, MODULE_DEFINITION_FILE)
      raw = files.find(file => file.path === posix.normalize(raw))?.bytes.toString('utf8') ?? ''
    }
    if (raw.includes('\n')) {
      const doc = parseDocument(raw, { logLevel: 'silent' })
      if (doc.errors.length > 0) errors.add('模块组合 YAML 无效')
      else {
        const visit = (value: unknown): void => {
          if (Array.isArray(value)) { value.forEach(visit); return }
          if (!isRecord(value)) return
          if (typeof value.name === 'string' && value.name.startsWith('.')) check(value.name, MODULE_DEFINITION_FILE)
          Object.values(value).forEach(child => { if (typeof child === 'object') visit(child) })
        }
        visit(doc.toJS())
      }
    }
  }
  for (const file of files) {
    if (/\.[cm]?js$/i.test(file.path)) {
      const code = file.bytes.toString('utf8')
      for (const match of code.matchAll(/(?:from\s*|import\s*\(|require\s*\()\s*['"](\.[^'"]+)['"]/g)) check(match[1]!, file.path)
    }
  }
  return [...errors]
}

function sharingSnapshot(dir: string, id: string, root: string) {
  const identity = moduleDirectoryIdentity(dir)
  const committed = readModuleDefinitionExport(dir)
  const definition = { path: MODULE_DEFINITION_FILE, bytes: Buffer.from(committed.text) }
  const builtinFiles = builtinAssets(id)
  const files = [definition, ...collectFiles(dir)]
  const missing = new Set<string>()
  const snapshot = validatePackageDefinition(dir, committed.text, withBuiltinAssets(files, builtinFiles), missing)
  const spec = snapshot.source as unknown as ModuleSpec
  assertShareableMemories(spec, root)
  const doc = snapshot.doc
  if (doc.get('id') === undefined) doc.set('id', id)
  const source = files.map(file => [file.path, sha(file.bytes)])
  definition.bytes = Buffer.from(doc.toString())
  const effectiveFiles = withBuiltinAssets(files, builtinFiles)
  if (identity === undefined || moduleDirectoryIdentity(dir) !== identity) stale()
  const revision = sha(JSON.stringify([identity, committed.revision, source, effectiveFiles.map(file => [file.path, sha(file.bytes)]), [], 0]))
  return { files, effectiveFiles, definition, spec, missing: [...missing], revision }
}

export async function exportModulePackage(root: string, request: ModuleExportRequest): Promise<ModuleExportResult> {
  assertTransferId(request.id)
  const resolved = resolveModuleDir(request.id, root)
  const dir = assertModuleDirectory(dirname(resolved), request.id)
  if (!modulePathExists(dir)) throw new Error('模块不存在')
  const read = () => {
    try { return sharingSnapshot(dir, request.id, root) } catch (error) {
      if (request.expectedRevision !== undefined) stale()
      throw error
    }
  }
  const { files, effectiveFiles, definition, spec, missing, revision: before } = read()
  const blockers = [...new Set([...missing, ...dependencyErrors(effectiveFiles, spec)])]
  const mode = request.mode ?? 'definition'
  const revision = sha(JSON.stringify([before, mode, request.memoryChoices ?? {}]))
  const result: ModuleExportResult = {
    id: request.id, name: spec.name || request.id, content: '', revision,
    filename: `${request.id}.${mode === 'zip' ? 'zip' : MODULE_DEFINITION_FILE}`,
    files: files.map((file) => ({ path: file.path, bytes: file.bytes.length })),
    warnings: ['不包含工作区指令、角色记忆文件、技能库；需要兼容的 Prompt Tool 与宿主。'],
    blockers: mode === 'zip' ? blockers : [],
    memoryConflicts: [], excludedMemoryCount: 0,
  }
  if (mode === 'definition') result.warnings!.push(...blockers)
  if (mode === 'definition' && files.length > 1) result.warnings!.push(`仅导出定义，不包含 ${files.length - 1} 个附属文件。`)
  const verify = (): void => { if (read().revision !== before) stale() }
  verify()
  if (request.preview) return result
  if (request.expectedRevision !== undefined && request.expectedRevision !== revision) stale()
  if (result.blockers!.length) throw new Error(result.blockers!.join('\n'))
  if (mode === 'definition') return { ...result, encoding: 'utf8', content: definition.bytes.toString('utf8') }
  const plugin = JSON.parse(readFileSync(join(dirname(packageEngineDir()), 'package.json'), 'utf8')) as { version: string }
  const manifest = Buffer.from(JSON.stringify({ version: PACKAGE_VERSION, definition: MODULE_DEFINITION_FILE, requires: { promptTool: plugin.version, renderVersion: STORAGE_VERSION }, files: Object.fromEntries(files.map((file) => [file.path, sha(file.bytes)])) }, null, 2))
  if (files.length + 1 > MAX_ASSET_FILES) throw new Error('包含清单后的模块包超过文件数量上限')
  if (files.reduce((sum, file) => sum + file.bytes.length, manifest.length) > MAX_ASSET_BYTES) throw new Error('包含清单后的预设包超过 64 MiB')
  const archive = await packZip([...files, { path: MANIFEST, bytes: manifest }].map((file) => ({ ...file, path: `${request.id}/${file.path}` })))
  if (archive.length > MAX_ASSET_BYTES) throw new Error('ZIP 超过 64 MiB，无法通过导入上限')
  verify()
  return { ...result, encoding: 'base64', content: Buffer.from(archive).toString('base64') }
}
