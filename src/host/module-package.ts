import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, posix } from 'node:path'
import { parseDocument } from 'yaml'
import { MAX_MODULE_ID_LENGTH, suffixedModuleId } from '../shared/module-ids.ts'
import type { AssetFile, AssetImportRequest, AssetSummary, ModuleExportRequest, ModuleExportResult } from '../shared/asset-transfer.ts'
import { MAX_ASSET_BYTES, MAX_ASSET_FILES, packZip, unpackZip } from './asset-archive.ts'
import { assertSafeRelativePath } from './asset-path.ts'
import { assertAssetFiles, decodeAssetFile, decodeAssetFiles, prepareImport, assetSourceDigest, type PackageFile } from './import-source.ts'
import { directoryVersionOf, computePreviewRevision } from './preview-revision.ts'
import { findModuleDir, packageModulesDir, userModulesDir } from './module-dirs.ts'
import { record as isRecord, revisionOf as sha, withModuleLock } from './module-write.ts'
import { atomicWriteTextFile } from './text-file.ts'
import type { ModuleSpec } from './module-spec.ts'
import { MODULE_DEFINITION_FILE } from './paths.ts'
import { assertWritableModulePath } from './capability-resources.ts'
import { memoryRoot } from './memory-root.ts'
import type { MemoryKnowledgeOwner } from './memory-knowledge.ts'
import { validateCustomTools } from './custom-tools.ts'
import { assertShareableMemories } from './legacy-export.ts'
import { finalizeModuleCandidate, isModuleRuntimeArtifact } from './write-module.ts'
import { installModuleDirectory } from './module-install-transaction.ts'
import { assertModuleId, assertModuleTree, assertModuleDirectory, canonicalModulesRoot, moduleDirectoryIdentity } from './module-install.ts'
import { createTargetQueue } from '../shared/target-queue.ts'
import { loadModuleDefinition, serializeModuleDefinition, validateModuleDefinitionDocument } from './module-slices.ts'

const MANIFEST = 'prompt-tool-package.json'
const PACKAGE_VERSION = 1
const STORAGE_VERSION = 6

class AssetTransferError extends Error {
  readonly code: string
  constructor(code: string, message: string) { super(message); this.code = code }
}

function stale(): never { throw new AssetTransferError('module-preview-stale', '预览已过期，请重新预览') }

function assertTransferId(id: string): void {
  assertModuleId(id)
  if (id.length > MAX_MODULE_ID_LENGTH) throw new Error('预设 id 过长')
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

function packageTemplate(files: readonly PackageFile[]) {
  const entries = new Map(files.map(file => [file.path, file.bytes]))
  return (file: unknown, path?: string): unknown => {
    if (file === undefined || file === '') return undefined
    if (typeof file !== 'string') throw new Error('templateFile 必须是字符串')
    const rawPath = posix.normalize(file)
    if (!path || file.includes('\\') || file.includes(':') || posix.isAbsolute(rawPath) || rawPath === '..' || rawPath.startsWith('../')
      || rawPath === 'rules' || rawPath.startsWith('rules/')) throw new Error('非法或外部模板资源：' + file)
    assertSafeRelativePath(path)
    const bytes = entries.get(path)
    if (bytes === undefined) throw new Error('缺失模板资源：' + path)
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

function validatePackageSpec(spec: ModuleSpec): void {
  if (spec.customTools !== undefined) {
    if (!Array.isArray(spec.customTools)) throw new Error('customTools 必须是数组')
    const errors = validateCustomTools(spec.customTools)
    if (errors.length > 0) throw new Error(errors.join('\n'))
  }
}

function packageContents(files: PackageFile[]) {
  const first = files[0]?.path.split('/')[0]
  if (first !== undefined && files.every((file) => file.path.startsWith(first + '/'))) {
    files = files.map((file) => ({ ...file, path: file.path.slice(first.length + 1) }))
  }
  for (const file of files) {
    if (file.path !== MANIFEST && !ownedFile(file.path)) throw new Error(`资源不属于预设交换范围：${file.path}`)
  }
  const manifest = files.find((file) => file.path === MANIFEST)
  if (manifest !== undefined) {
    const value: unknown = JSON.parse(manifest.bytes.toString('utf8'))
    if (!isRecord(value) || value.version !== PACKAGE_VERSION || value.definition !== MODULE_DEFINITION_FILE || !isRecord(value.files)) throw new Error(`包清单必须声明 definition: ${MODULE_DEFINITION_FILE}`)
    if (isRecord(value.requires) && typeof value.requires.renderVersion === 'number' && value.requires.renderVersion > STORAGE_VERSION) throw new Error('模块包需要较新的 Prompt Tool')
    const entries = files.filter((file) => file !== manifest)
    if (Object.keys(value.files).length !== entries.length) throw new Error('包清单与文件集合不一致')
    for (const file of entries) if (value.files[file.path] !== sha(file.bytes)) throw new Error(`包文件摘要不符：${file.path}`)
    const definition = entries.find(file => file.path === value.definition)
    if (!definition) throw new Error(`包中缺失清单声明的定义：${value.definition}`)
    return { files: entries, definition }
  }
  return { files }
}

function isArchive(input: AssetFile[]): boolean {
  return input.length === 1 && /\.zip$/i.test(input[0]!.path)
}

async function openModuleSource(input: AssetFile[] | PackageFile): Promise<PackageFile[]> {
  if (Array.isArray(input) && !isArchive(input)) return decodeAssetFiles(input)
  const upload = Array.isArray(input) ? { path: input[0]!.path, bytes: decodeAssetFile(input[0]!) } : input
  const files = /\.zip$/i.test(upload.path) ? await unpackZip(upload.bytes) : [upload]
  assertAssetFiles(files, file => file.bytes.length)
  return files
}

function targetId(root: string, wanted: string, request: AssetImportRequest): string {
  assertTransferId(wanted)
  if (request.targetId !== undefined || request.overwrite) return wanted
  let id = wanted
  for (let n = 1; existsSync(join(root, id)); n++) id = suffixedModuleId(wanted, n === 1 ? '-copy' : `-copy-${n}`)
  return id
}

type PreparedImport = ReturnType<typeof prepareImport>
type ReadyModuleImport = {
  prepared: Extract<PreparedImport, { state: 'ready' }>
  summary: AssetSummary
  sourceDigest: string
  previewRevision: string
}

function revisionOf(sourceDigest: string, request: AssetImportRequest, id: string, targetVersion: string | null, root: string, builtinFiles: readonly PackageFile[]): string {
  return computePreviewRevision({
    files: [{ path: 'source', content: sourceDigest }, { path: 'choices', content: JSON.stringify([id, request.targetName ?? '', request.overwrite === true, request.sourceKind ?? null]) },
      { path: 'builtin-assets', content: JSON.stringify(builtinFiles.map(file => [file.path, sha(file.bytes)])) }],
    ...(request.promptOrderCharacterId === undefined ? {} : { orderCharacterId: request.promptOrderCharacterId }),
    converter: 'asset-import/2',
    target: { kind: 'module-package', targetId: id, targetVersion, ownerModule: root },
  })
}

export async function previewModuleSource(root: string, input: AssetFile[] | PackageFile, request: AssetImportRequest, signal?: AbortSignal) {
  const files = await openModuleSource(input)
  signal?.throwIfAborted()
  return previewPackage(root, files, request)
}

export function moduleImportPreview(root: string, files: AssetFile[], request: AssetImportRequest) {
  return previewPackage(root, decodeAssetFiles(files), request)
}

function previewPackage(root: string, input: PackageFile[], request: AssetImportRequest): ReadyModuleImport | Exclude<PreparedImport, { state: 'ready' }> {
  const { files, definition } = packageContents(input)
  const prepared = prepareImport(files.filter(file => !isModuleRuntimeArtifact(file.path)), request, definition)
  if (prepared.state !== 'ready') return prepared
  const builtinFiles = builtinAssets(prepared.spec.id)
  const provided = prepared.files
  const merged = withBuiltinAssets(provided, builtinFiles)
  const snapshot = validateModuleDefinitionDocument(join(root, prepared.spec.id), prepared.doc, prepared.yaml,
    { loadTemplate: packageTemplate(merged) })
  validatePackageSpec(snapshot.source as unknown as ModuleSpec)
  const id = targetId(root, request.targetId ?? prepared.spec.id, request)
  const target = assertModuleDirectory(root, id, true)
  const installedFiles = id !== prepared.spec.id ? merged : provided
  for (const file of installedFiles) assertWritableModulePath(file.path)
  assertAssetFiles(installedFiles, file => file.bytes.length)
  const version = directoryVersionOf(target)
  const sourceDigest = assetSourceDigest(files)
  const previewRevision = revisionOf(sourceDigest, request, id, version, root, builtinFiles)
  return {
    prepared: { ...prepared, files: installedFiles }, sourceDigest, previewRevision,
    summary: { sourceName: prepared.sourceName, kind: prepared.kind, targetId: id, targetName: request.targetName ?? prepared.spec.name,
      exists: version !== null, files: installedFiles.map((file) => ({ path: file.path, bytes: file.bytes.length })),
      configCount: prepared.spec.rules?.length ?? 0,
      warnings: id !== prepared.spec.id && snapshot.variableGroup ? ['另存为新 ID 后不再加入原会话变量共享组。'] : [] },
  }
}

const installs = createTargetQueue()
type ModulePackageInstallOptions = {
  preserveAssets?: boolean
  signal?: AbortSignal
  knowledge?: () => MemoryKnowledgeOwner | undefined
  expectedBindingRevision?: string | null
}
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
    const replace = async (handoff?: { beforeCommit(): void; commit(): Promise<void> }) => installModuleDirectory({
      root,
      id,
      expectedVersion: version,
      signal: options.signal,
      ...handoff,
      build: (candidate) => {
        if (exists) {
          const preserveTree = options.preserveAssets || preview.prepared.kind === 'st-character' || preview.prepared.kind === 'native-character'
          for (const entry of readdirSync(target)) {
            if (entry.toLowerCase() === MODULE_DEFINITION_FILE || isModuleRuntimeArtifact(entry)) continue
            if (!preserveTree && entry.toLowerCase() !== 'data') continue
            const path = join(target, entry)
            assertModuleTree(path)
            cpSync(path, join(candidate, entry), { recursive: true })
          }
        }
        for (const file of preview.prepared.files.filter((file) => file.path !== MANIFEST && file.path !== MODULE_DEFINITION_FILE)) {
          const relative = assertSafeRelativePath(file.path)
          assertWritableModulePath(relative)
          const path = join(candidate, relative)
          mkdirSync(dirname(path), { recursive: true })
          const key = file.path.toLowerCase()
          if ((key === 'memory.md' || key.startsWith('data/')) && existsSync(path)) continue
          writeFileSync(path, file.bytes)
        }
        const doc = preview.prepared.doc.clone()
        doc.set('name', preview.summary.targetName)
        finalizeModuleCandidate(candidate, id, doc)
      },
    })
    // 只有受控升级和已持久化记忆的覆盖需要交接。普通模块可离线安装。
    const needsHandoff = options.expectedBindingRevision !== undefined || (exists && existsSync(memoryRoot(target)))
    const owner = needsHandoff ? options.knowledge?.() : undefined
    if (needsHandoff && !owner) throw new Error('模块记忆存储不可用，无法交接已有记忆')
    const outcome = owner
      ? await owner.withModuleReplacement(target, options.signal ?? new AbortController().signal, options.expectedBindingRevision, replace)
      : await replace()
    if (outcome.state === 'conflict') stale()
    if (outcome.state === 'recovery-required') {
      throw new AssetTransferError('module-recovery-required', `安装或状态提交结果无法确认，当前目录与原目录备份均已保留；请停止重试，重新打开持久状态并核对绑定身份后恢复匹配目录。原目录备份：${outcome.backupPath}`)
    }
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
  assertAssetFiles(merged, file => file.bytes.length)
  return merged
}

function sharingSnapshot(dir: string, id: string, root: string, mode: 'definition' | 'zip') {
  const identity = moduleDirectoryIdentity(dir)
  const file = join(dir, MODULE_DEFINITION_FILE)
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (info && !info.isFile()) throw new Error('module.yml 必须是普通文件')
  const rootDigest = info ? sha(readFileSync(file)) : null
  const snapshot = loadModuleDefinition(dir)
  const spec = snapshot.source as unknown as ModuleSpec
  assertShareableMemories(spec, root)
  let { text } = serializeModuleDefinition(snapshot)
  if (spec.id === undefined) {
    const doc = parseDocument(text)
    doc.set('id', id)
    text = doc.toString()
  }
  const definition = { path: MODULE_DEFINITION_FILE, bytes: Buffer.from(text) }
  const files = mode === 'zip' ? [definition, ...collectFiles(dir)] : [definition]
  const digests = Object.fromEntries(files.map(file => [file.path, sha(file.bytes)]))
  if (identity === undefined || moduleDirectoryIdentity(dir) !== identity) stale()
  const revision = sha(JSON.stringify([identity, snapshot.revision, rootDigest, digests]))
  return { files, digests, text, spec, revision, rootDigest }
}

function packageManifest(files: PackageFile[], digests: Record<string, string>) {
  const plugin = JSON.parse(readFileSync(new URL(import.meta.resolve('dsh-plugin-prompt-tool/package.json')), 'utf8')) as { version: string }
  const manifest = Buffer.from(JSON.stringify({ version: PACKAGE_VERSION, definition: MODULE_DEFINITION_FILE, requires: { promptTool: plugin.version, renderVersion: STORAGE_VERSION }, files: digests }, null, 2))
  if (files.length + 1 > MAX_ASSET_FILES) throw new Error('包含清单后的模块包超过文件数量上限')
  if (files.reduce((sum, file) => sum + file.bytes.length, manifest.length) > MAX_ASSET_BYTES) throw new Error('包含清单后的预设包超过 64 MiB')
  return manifest
}

export function readModuleUpgradeFiles(dir: string, definition: string): AssetFile[] {
  const id = basename(dir)
  assertTransferId(id)
  const read = () => sharingSnapshot(dir, id, dirname(dir), 'zip')
  const { files, digests, revision } = read()
  packageManifest(files, digests)
  const result: AssetFile[] = files.map(({ path, bytes }) => path === MODULE_DEFINITION_FILE
    ? { path, content: definition }
    : { path, encoding: 'base64', content: bytes.toString('base64') })
  if (read().revision !== revision) stale()
  return result
}

export async function exportModulePackage(root: string, request: ModuleExportRequest): Promise<ModuleExportResult> {
  assertTransferId(request.id)
  const dir = assertModuleDirectory(root, request.id)
  const mode = request.mode ?? 'definition'
  if (request.writeBack !== undefined) {
    if (request.writeBack !== 'export' && !(request.writeBack === 'only' && mode === 'definition')) throw new Error('回写操作无效')
    if (dirname(dir) !== canonicalModulesRoot(userModulesDir()) || request.preview || !request.expectedRevision) throw new Error('请先预览可写的用户模块')
  }
  const read = () => {
    try { return sharingSnapshot(dir, request.id, root, mode) } catch (error) {
      if (request.expectedRevision !== undefined) stale()
      throw error
    }
  }
  const { files, digests, text, spec, rootDigest, revision: before } = read()
  const revision = sha(JSON.stringify([before, mode]))
  const result: ModuleExportResult = {
    id: request.id, name: spec.name || request.id, content: '', revision,
    filename: `${request.id}.${mode === 'zip' ? 'zip' : MODULE_DEFINITION_FILE}`,
    files: files.map((file) => ({ path: file.path, bytes: file.bytes.length })),
    warnings: ['不包含工作区指令、角色记忆文件、模块私有数据和技能库。需要兼容的 Prompt Tool 与宿主。'],
    blockers: [],
  }
  if (request.preview) return result
  if (request.expectedRevision !== undefined && request.expectedRevision !== revision) stale()
  const verify = (): void => { if (read().revision !== before) stale() }
  const finish = (): void => {
    if (!request.writeBack || rootDigest === digests[MODULE_DEFINITION_FILE]) return verify()
    withModuleLock(root, request.id, () => {
      atomicWriteTextFile(join(dir, MODULE_DEFINITION_FILE), text, { beforeReplace: verify })
    })
  }
  if (mode === 'definition') {
    finish()
    return request.writeBack === 'only' ? result : { ...result, encoding: 'utf8', content: text }
  }
  const manifest = packageManifest(files, digests)
  const archive = await packZip([...files, { path: MANIFEST, bytes: manifest }].map((file) => ({ ...file, path: `${request.id}/${file.path}` })))
  if (archive.length > MAX_ASSET_BYTES) throw new Error('ZIP 超过 64 MiB，无法通过导入上限')
  finish()
  return { ...result, encoding: 'base64', content: Buffer.from(archive).toString('base64') }
}
