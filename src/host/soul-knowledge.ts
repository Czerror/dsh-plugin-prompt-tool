import { isTimelineSource } from './capability-resources.ts'
import type { KnowledgeDocument } from './module-retrieval.ts'
import { constants, lstatSync, mkdirSync, realpath, realpathSync, readFileSync, writeFileSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { lstat, open, opendir } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { createTargetQueue } from '../shared/target-queue.ts'
import { canonicalDirectory, directoryKey, revisionOf } from './module-write.ts'
import { assertModuleSnapshotSource } from './module-install.ts'
import { packageModulesDir } from './module-dirs.ts'
import { readNamedModuleMeta } from './module-slices.ts'
import type { LoadRetrievalSession } from './module-retrieval.ts'
import { createRetrievalEventProjection, retrievalEventRevision } from './module-retrieval.ts'
import { ledgerVersion, readLedgerIndex, readSoulLedgerProjection } from './soul-ledger.ts'
import { pendingPage } from './soul-recall.ts'
import { legacyGrant, manageLegacy, type LegacyRequest } from './soul-legacy.ts'
import { isProtectedDataPath } from './capability-resources.ts'
import { openAssistedBudget } from './soul-assisted-budget.ts'
import { createSoulEvidence, type SoulAccess } from './soul-evidence.ts'
import { installModulePackage } from './module-package.ts'
import { runModuleDataImport, type ModuleDataImportRequest } from './module-data-import.ts'
import { createProjectIdentities } from './soul-project-identity.ts'
import type { AssetFile, AssetImportRequest } from '../shared/asset-transfer.ts'
import type { BridgeValueMap } from '../shared/bridge-contract.ts'

const source = z.object({ id: z.string(), path: z.string(), scope: z.string(), version: z.string(), revoked: z.boolean() }).strict()
const project = z.object({ sessionId: z.string(), path: z.string(), identity: z.string() }).strict()
const history = z.object({ id: z.string(), sessionId: z.string(), seqs: z.array(z.number()), versions: z.array(z.string()), scope: z.string(), revoked: z.boolean(), automatic: z.boolean().optional() }).strict()
const participation = z.object({ sessionId: z.string(), boundary: z.number(), cursor: z.number(), scope: z.string(), generation: z.string(), parent: z.string().optional(), recordBoundary: z.number().optional(), grants: z.array(z.string()), evidenceGrants: z.array(z.string()).optional(), evidenceBoundary: z.number().optional(), rootSessionId: z.string(), rootMessageId: z.string().optional() }).strict()
const recorded = z.object({ operation: z.string(), entryId: z.string(), sourceId: z.string(), sessionId: z.string(), seq: z.number(), time: z.number(), version: z.string(), scope: z.string(), rootSessionId: z.string(), rootMessageId: z.string().optional(), pending: z.boolean() }).strict()
const publication = z.object({ id: z.string(), path: z.string(), scope: z.string(), version: z.string(), roots: z.array(z.string()), rootVersions: z.array(z.string()), refs: z.array(z.string()) }).strict()
const assessment = z.object({ decision: z.enum(['adopt', 'candidate']), reason: z.string().trim().min(1).max(2048), unresolved: z.boolean(), counterRefs: z.array(z.string()).max(200) }).strict()
const learning = z.object({ id: z.string(), text: z.string(), layer: z.enum(['expression', 'judgment', 'experience', 'core', 'locked']), sourceId: z.string(), sourceVersion: z.string(), scope: z.string(), state: z.enum(['candidate', 'adopted', 'forgotten', 'withdrawn']), evidence: z.array(z.object({ id: z.string(), version: z.string() }).strict()).optional(), roots: z.array(z.string()).optional(), refs: z.array(z.string()).optional(), assessment: assessment.optional(), previous: z.string().optional(), confirmation: z.object({ sessionId: z.string(), revision: z.string() }).strict().optional(), inactiveReason: z.string().optional() }).strict()
const binding = z.object({ directory: z.string(), moduleIdentity: z.string(), assistedIdentity: z.string().optional(), root: z.string(), identity: z.string(), read: z.array(z.string()), write: z.array(z.string()), revision: z.string(), generation: z.string().optional(), sources: z.array(source).optional(), projects: z.array(project).optional(), histories: z.array(history).optional(), continuity: z.object({ enabled: z.boolean(), enabledAt: z.number(), generation: z.string() }).strict().optional(), participants: z.array(participation).optional(), records: z.array(recorded).optional(), legacy: z.array(legacyGrant).optional(), publications: z.array(publication).optional(), learning: z.array(learning).optional() }).strict()
const definition = defineDomain({ name: 'prompt_tool_soul_knowledge', version: 1, tables: { bindings: domainTable(binding) } })
const conflictDefinition = defineDomain({ name: 'prompt_tool_soul_conflicts', version: 1, tables: { conflicts: domainTable(z.literal(true)) } })
type Binding = z.infer<typeof binding>
type History = z.infer<typeof history>
interface ProjectScope { directory: string; sessionId: string; permissions?: SoulAccess }
interface EvidenceScope extends ProjectScope { search?: boolean; sessionIds?: readonly string[] }
type ProjectState = Pick<Binding, 'projects' | 'participants' | 'continuity' | 'sources' | 'histories'>
function currentProject(value: ProjectState, sessionId: string) {
  return value.projects?.find(row => row.sessionId === sessionId)
}

function selectedProjects(value: Binding, sessionId?: string) {
  if (!sessionId) return value.projects ?? []
  const selected = currentProject(value, sessionId)
  return selected ? [selected] : []
}
function continuityStatus(value: ProjectState, sessionId: string) {
  const current = currentProject(value, sessionId)
  const enabled = value.continuity?.enabled === true
  const participating = enabled
  const nextAction = enabled ? undefined : 'enable'
  const guidance = enabled ? '持续记忆已启用，各项目共享正式记忆。'
    : '请用户在主会话用 /prompt-tool knowledge 指定 moduleId、action=enable 和 expectedRevision=binding.revision。'
  return { enabled, hasProject: !!current, participating, ...(nextAction ? { nextAction } : {}), guidance }
}
export interface SoulKnowledgeRequest { moduleId: string; action: 'status' | 'preview' | 'confirm' | 'sources' | 'source-preview' | 'source-confirm' | 'revoke' | 'project' | 'enable' | 'disable' | 'learning-list' | 'learning-confirm' | 'learning-forget' | 'learning-withdraw' | LegacyRequest['action']; root?: string; read?: string[]; write?: string[]; expectedRevision?: string; path?: string; scope?: 'general' | 'project'; projectDirectory?: string; sourceId?: string; sessionId?: string; seqs?: number[]; entryId?: string; limit?: number; cursor?: string }
export interface SoulKnowledgeOwner {
  bindingState(directory: string): 'bound' | 'unbound' | 'unavailable'
  continuityEnabled(directory: string): boolean
  hasOverview(moduleId: string): boolean
  pendingCount(directory: string): number | undefined
  onOverviewChange(listener: () => void): () => void
  publications(directory: string, sessionId: string): KnowledgeDocument[]
  fileEvidence(directory: string, absolute: string): readonly string[]
  confirmedLearning(directory: string, sessionId: string): z.infer<typeof learning>[]
  assisted: Awaited<ReturnType<typeof openAssistedBudget>>
  onChange(listener: () => void): () => void
  control(directory: string, sessionId?: string, permissions?: SoulAccess): (sourceIds?: readonly string[]) => void
  status(directory: string, sessionId?: string): { state: 'unbound' | 'bound' | 'unavailable'; binding?: Binding; continuity?: ReturnType<typeof continuityStatus>; consolidationRevision?: string; learningRevision?: string; reason?: string; entry: string }
  legacyIds(directory: string, sessionId: string): ReadonlySet<string>
  settings(directory: string, sessionId: string, cwd: string): { view: BridgeValueMap['soulKnowledge']; bindingRevision?: string }
  bind(directory: string, root: string, sessionId: string, cwd: string, signal: AbortSignal, assertAuthorized: () => void): Promise<void>
  preview(directory: string, request: SoulKnowledgeRequest, signal: AbortSignal): Promise<Record<string, unknown>>
  confirm(directory: string, request: SoulKnowledgeRequest, signal: AbortSignal): Promise<ReturnType<SoulKnowledgeOwner['status']>>
  upgrade(directory: string, files: AssetFile[], request: AssetImportRequest, expectedBindingRevision: string | null, signal: AbortSignal): Promise<{ id: string; backupPath?: string }>
  importData(directory: string, request: ModuleDataImportRequest, signal: AbortSignal): ReturnType<typeof runModuleDataImport>
  sources(directory: string, sessionId: string): { state: string; documents: KnowledgeDocument[]; histories: z.infer<typeof history>[] }
  withProject<T>(scopes: readonly ProjectScope[], signal: AbortSignal | undefined, callback: () => T | Promise<T>): Promise<T>
  withEvidence<T>(scopes: readonly EvidenceScope[], signal: AbortSignal | undefined, callback: (verify: () => Promise<void>) => T | Promise<T>): Promise<T>
  readEvidence: LoadRetrievalSession
  learn(directory: string, sessionId: string, request: { text: string; layer: string; ref: string; refs?: string[]; assessment?: z.infer<typeof assessment>; expectedRevision: string; basis?: string; previous?: string }, signal: AbortSignal, assertAuthorized?: () => void, permissions?: SoulAccess & { learn: 'candidate' | 'allow' | 'deny' }): Promise<Record<string, unknown>>
  learning(directory: string, sessionId: string, includeInactive?: boolean, confirmedOnly?: boolean): z.infer<typeof learning>[]
  manage(directory: string, request: SoulKnowledgeRequest, sessionId: string, signal: AbortSignal, assertAuthorized?: () => void): Promise<Record<string, unknown>>
  assertFile(directory: string, absolute: string, sessionId?: string, write?: boolean): void
  observe(directory: string, sessionId: string, eventSeq?: number, parentSessionId?: string, assertAuthorized?: () => void, attached?: boolean, cwd?: string, parentAccess?: SoulAccess): Promise<void>
  record(directory: string, sessionId: string, operation: string, commit: (source: ContinuitySource) => { entry: Record<string, unknown> }, signal: AbortSignal, permissions?: SoulAccess): Promise<Record<string, unknown> & { reference?: z.infer<typeof recorded> }>
  evidenceRecord(directory: string, sessionId: string, entryId: string): z.infer<typeof recorded> | undefined
  records(directory: string, sessionId: string): z.infer<typeof recorded>[]
  pendingPage(scope: ProjectScope, options: { limit?: number; cursor?: string }, signal: AbortSignal, verify: () => void): Promise<ReturnType<typeof pendingPage>>
  pendingEntryIds(directory: string, sessionId: string, ids: ReadonlySet<string>): string[]
  recording(directory: string, sessionId: string): { persisted: number; pending: number; derivedFailed: number }
  consolidate(directory: string, sessionId: string, request: { expectedRevision: string; text: string; refs: string[] }, signal: AbortSignal, assertAuthorized?: () => void, permissions?: SoulAccess & { overview?: boolean }): Promise<Record<string, unknown>>
  dispose(): Promise<void>
}
export interface ContinuitySource { sourceId: string; sessionId: string; seq: number; time: number; version: string; scope: string; operation: string; rootSessionId: string; rootMessageId?: string }
const protectedPath = (path: string) => path.split('/').some(part => isTimelineSource(part.toLowerCase()) || /^(?:\.soul|\.runtime|SELF(?:\..*)?|AGENTS\.md|CLAUDE\.md|ledger(?:\..*)?|state(?:-.*)?\.json)$/i.test(part))
function safePath(path: unknown): asserts path is string {
  if (typeof path !== 'string' || !path || path.includes('\\') || path.includes(':') || path.includes('\0') || isAbsolute(path) || path.split('/').some(p => !p || p === '.' || p === '..') || protectedPath(path)) throw new Error('知识库资料范围非法或属于保护区域')
}
function assertWritableRoot(physical: string) {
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
function identity(path: string, verified?: Set<string>): string {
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
export async function openSoulKnowledge(facility: DomainFacility, loadSession?: LoadRetrievalSession, warn?: (message: string) => void): Promise<SoulKnowledgeOwner> {
  const assisted = await openAssistedBudget(facility)
  const changeListeners = new Set<() => void>()
  const overviewListeners = new Set<() => void>()
  const boundModuleIds = new Set<string>()
  const overviewCounts = new Map<string, { version: string; pending: number }>()
  const notifyOverview = () => {
    overviewCounts.clear()
    for (const listener of overviewListeners) { try { listener() } catch {} }
  }
  const domain = await facility.open(definition).catch(async error => {
    await assisted.dispose().catch(() => {})
    throw error
  })
  const table = domain.table('bindings'), queue = createTargetQueue()
  const conflictDomain = await facility.open(conflictDefinition).catch(async error => {
    await Promise.allSettled([domain.close(), assisted.dispose()])
    throw error
  })
  const conflicts = conflictDomain.table('conflicts')
  const controls = new Map<string, { revision: string; token: symbol }>()
  const projects = createProjectIdentities(path => {
    for (const [id, value] of table.entries()) {
      if (value.projects?.some(row => row.path === path)) controls.delete(id)
    }
    for (const listener of changeListeners) { try { listener() } catch {} }
  })
  const projectIdentity = projects.read
  const prepareProjects = async (value: Binding, signal?: AbortSignal, sessionId?: string) => {
    for (const row of selectedProjects(value, sessionId)) {
      if ((await projects.prepare(row.path, signal)).identity !== row.identity) throw new Error('会话项目身份变化，不能扩大授权')
    }
  }
  const saveBinding = async (id: string, value: Binding) => {
    const changed = table.get(id)?.revision !== value.revision
    await table.put(id, value)
    boundModuleIds.add(directoryKey(basename(value.directory)))
    indexes.delete(value)
    indexOf(value)
    const revision = consolidationRevision(value)
    if (controls.get(id)?.revision !== revision) controls.set(id, { revision, token: Symbol() })
    if (changed) notifyOverview()
    for (const listener of changeListeners) { try { listener() } catch {} }
    return revision
  }
  const unavailable = new Set<string>()
  const conflicted = (source: History) => {
    if (!unavailable.size && !conflicts.size) return false
    const id = revisionOf(JSON.stringify(source))
    return unavailable.has(id) || !!conflicts.get(id)
  }
  const evidence = createSoulEvidence(loadSession, async (rows, references) => {
    const changes = new Map<string, boolean>()
    for (const row of rows) {
      const mismatch = row.seqs.some((seq, index) => references.has(seq) && references.get(seq)!.version !== row.versions[index])
      if (!mismatch && (!conflicts.size && !unavailable.size || row.seqs.some(seq => !references.has(seq)))) continue
      const id = revisionOf(JSON.stringify(row))
      if (mismatch) {
        if (conflicts.get(id)) continue
        unavailable.add(id)
      } else if (!conflicts.get(id) && !unavailable.has(id)) continue
      changes.set(id, mismatch)
    }
    for (const [id, mismatch] of changes) {
      if (mismatch) await conflicts.put(id, true)
      else if (conflicts.get(id)) await conflicts.delete(id)
      unavailable.delete(id)
      notifyOverview()
      for (const listener of changeListeners) { try { listener() } catch {} }
    }
  })
  const observationCursors = new Map<string, number>()
  const loadEvidence = evidence.load
  let active = true
  const pending = new Set<Promise<unknown>>()
  const previews = new Map<string, string>()
  const bindingPreviews = new Map<string, { revision?: string; metadataRevision?: string }>()
  const key = (directory: string) => directoryKey(canonicalDirectory(directory))
  const assertActive = () => { if (!active) throw new Error('知识库持久状态已释放') }
  const moduleStamp = (directory: string) => {
    return revisionOf(JSON.stringify([identity(directory), readNamedModuleMeta(directory).revision]))
  }
  const consolidationRevision = (value: Binding) => {
    const recordedSources = new Set(value.records?.map(record => record.sourceId))
    return revisionOf(JSON.stringify({ ...value, revision: undefined,
      participants: value.participants?.map(({ cursor: _cursor, grants: _grants, evidenceGrants: _evidenceGrants, ...row }) => row),
      histories: value.histories?.filter(row => !row.automatic || recordedSources.has(row.id) || row.revoked),
    }))
  }
  const assertIdentity = (directory: string, current: Pick<Binding, 'moduleIdentity' | 'root' | 'identity' | 'read' | 'write'>, verifiedModuleStamp?: string) => {
    if (verifiedModuleStamp === undefined) assertModuleSnapshotSource(dirname(directory), basename(directory))
    else if (moduleStamp(directory) !== verifiedModuleStamp) throw new Error('来源模块身份已变化，请重新预览确认')
    const verified = new Set<string>()
    if (identity(directory, verified) !== current.moduleIdentity) throw new Error('来源模块身份已变化，请重新预览确认')
    if (identity(current.root, verified) !== current.identity) throw new Error('知识库真实身份已变化，请重新预览确认')
    for (const path of [...current.read, ...current.write]) {
      safePath(path)
      const absolute = join(current.root, path)
      const parent = dirname(absolute)
      if (!verified.has(parent)) checkedDirectory(parent, verified)
      const stat = lstatSync(absolute)
      if (stat.isSymbolicLink() || current.read.includes(path) && !stat.isFile() || current.write.includes(path) && !stat.isDirectory()) throw new Error('授权资料类型已变化或被替换为链接')
    }
  }
  const status = (directory: string, verifiedModuleStamp?: string): ReturnType<SoulKnowledgeOwner['status']> => {
    assertActive()
    const current = table.get(revisionOf(key(directory))), entry = '/prompt-tool knowledge <JSON>'
    if (!current) return { state: 'unbound', entry }
    try {
      assertIdentity(directory, current, verifiedModuleStamp)
      const snapshot = structuredClone(current)
      if (snapshot.sources?.length) snapshot.sources = [...new Map(snapshot.sources.map(row => [row.path, row])).values()]
      const revision = consolidationRevision(snapshot)
      return { state: 'bound', binding: snapshot, consolidationRevision: revision, learningRevision: revision, entry }
    } catch (error) { return { state: 'unavailable', reason: String((error as Error).message), entry } }
  }
  const prepareTarget = (directory: string, request: SoulKnowledgeRequest) => {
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
  const inspectTarget = async (id: string, directory: string, target: ReturnType<typeof prepareTarget>, check: () => void, writeOnly = false) => {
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
    const current = table.get(revisionOf(id))
    const metadataRevision = revisionOf(JSON.stringify([id, stamp, root, read, write, snapshot, current?.revision ?? null]))
    return { snapshot, byPath, selected, metadataRevision }
  }
  const digestSelection = async (root: string, selected: Awaited<ReturnType<typeof inspectTarget>>['selected'], check: () => void) => {
    const buffer = Buffer.allocUnsafe(64 * 1024), digests: string[] = []
    for (const { path, version } of selected) digests.push(await selectedFileDigest(join(root, path), version, buffer, check))
    return digests
  }
  const stalePreview = () => new Error('知识库预览已失效，请重新预览确认')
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
  const requireBinding = (directory: string) => {
    const value = status(directory)
    if (value.state !== 'bound' || !value.binding) throw new Error('知识库未接入或授权不可用：' + (value.reason ?? value.state))
    return value.binding
  }
  const readBinding = (directory: string, id = key(directory)) => {
    assertActive()
    const value = table.get(revisionOf(id))
    if (!value) throw new Error('知识库未接入或授权不可用')
    assertIdentity(directory, value)
    return value
  }
  const indexes = new WeakMap<Binding, { byId: Map<string, History>; bySession: Map<string, History[]>; recorded: Set<string> }>()
  const indexOf = (value: Binding) => {
    let index = indexes.get(value)
    if (!index) {
      const byId = new Map<string, History>(), bySession = new Map<string, History[]>()
      for (const row of value.histories ?? []) {
        byId.set(row.id, row)
        let rows = bySession.get(row.sessionId)
        if (!rows) { rows = []; bySession.set(row.sessionId, rows) }
        rows.push(row)
      }
      index = { byId, bySession, recorded: new Set(value.records?.map(row => row.sourceId)) }
      indexes.set(value, index)
    }
    return index
  }
  const commitTarget = (directory: string, target: ReturnType<typeof prepareTarget>, value: Awaited<ReturnType<typeof inspectTarget>>, previous?: Binding): Binding => {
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
  const scopeOf = (value: ProjectState, sessionId: string) => {
    const selected = currentProject(value, sessionId)
    if (selected && projectIdentity(selected.path).identity !== selected.identity) throw new Error('会话项目身份变化，不能扩大授权')
    return selected?.identity
  }
  const selectProject = async (next: ProjectState, sessionId: string, path: string, signal: AbortSignal) => {
    if (next.participants?.some(row => row.sessionId === sessionId && row.parent)) throw new Error('子任务只能继承派发时的项目')
    const chosen = await projects.prepare(path, signal)
    const others = (next.projects ?? []).filter(row => row.sessionId !== sessionId || row.identity !== chosen.identity)
    if (others.some(row => row.sessionId === sessionId && row.path === chosen.path)) throw new Error('会话项目身份变化，不能扩大授权')
    next.projects = [{ sessionId, ...chosen }, ...others]
  }
  const enableContinuity = (next: ProjectState) => {
    if (!next.continuity?.enabled) next.continuity = { enabled: true, enabledAt: Date.now(), generation: randomUUID() }
  }
  const joinContinuity = async (next: ProjectState, sessionId: string, signal: AbortSignal) => {
    const control = next.continuity
    if (!control?.enabled) return
    const scope = scopeOf(next, sessionId) ?? 'general'
    const participants = next.participants ??= []
    const prior = participants.find(row => row.sessionId === sessionId && row.generation === control.generation)
    if (prior?.scope === scope) return
    const session = await evidence.loadRaw(sessionId, signal)
    if (!session || session.id !== sessionId) throw new Error('无法核实启用会话界线')
    const boundary = session.snapshotEvents().reduce((max, event) => Math.max(max, event.seq), -1)
    scopeOf(next, sessionId)
    const grants = next.histories?.filter(row => !row.revoked && row.sessionId === sessionId).map(row => row.id) ?? []
    if (prior) participants.splice(participants.indexOf(prior), 1)
    participants.push({ sessionId, scope, boundary, cursor: boundary, generation: control.generation, rootSessionId: sessionId, grants })
  }
  const readSource = (value: Binding, item: z.infer<typeof source>): KnowledgeDocument => {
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
  const accessFor = (value: Binding, sessionId: string, permissions?: SoulAccess) => {
    const project = scopeOf(value, sessionId)
    const participant = value.participants?.findLast(row => row.sessionId === sessionId)
    const memory = permissions?.memory ?? (participant?.parent ? 'delegated' : 'global')
    const evidence = permissions?.evidence ?? memory
    const permitted = (level: SoulAccess['memory'], ids?: string[]) => {
      const grants = level === 'delegated' ? new Set(ids) : undefined
      return (row: History | z.infer<typeof source>) => !row.revoked && (level === 'global' || grants?.has(row.id) === true)
    }
    const authorizedRoot = permitted(memory, participant?.grants)
    const evidenceRoot = permitted(evidence, participant?.evidenceGrants ?? participant?.grants)
    const local = (row: History) => row.sessionId === sessionId && row.scope === (project ?? 'general')
    const allowedSource = (row: History | z.infer<typeof source>) => 'seqs' in row && row.automatic
      ? local(row) || indexOf(value).recorded.has(row.id)
      : row.scope === 'general' || row.scope === project
    const authorized = (row: History | z.infer<typeof source>) => authorizedRoot(row) && allowedSource(row)
    const histories = (sessionIds?: ReadonlySet<string>) => {
      const candidates = sessionIds ? [...sessionIds].flatMap(id => indexOf(value).bySession.get(id) ?? []) : value.histories ?? []
      return candidates.filter(row => evidenceRoot(row) && allowedSource(row))
    }
    const boundary = memory === 'delegated' && participant?.parent ? participant.recordBoundary ?? 0 : undefined
    const evidenceBoundary = evidence === 'delegated' && participant?.parent ? participant.evidenceBoundary ?? participant.recordBoundary ?? 0 : undefined
    return { project, participant, local, allowedSource, authorized, authorizedRoot, histories, boundary, evidenceRoot, evidenceBoundary }
  }
  const recordView = (directory: string, value: Binding, authorized: (row: History) => boolean, sessionId?: string, boundary?: number) => {
    const sourceAt = (id: string) => {
      const row = indexOf(value).byId.get(id)
      if (row && authorized(row) && !conflicted(row)) return row
    }
    let records: NonNullable<Binding['records']> | undefined
    const entryIds = new Set<string>(), sourceIds = new Set<string>()
    const visible = () => {
      if (records) return records
      if (!value.records?.length) return []
      const { origins, current } = readLedgerIndex(directory)
      records = value.records.filter((record, index) => {
        if (boundary !== undefined && index >= boundary && sessionId !== record.sessionId) return false
        const origin = origins.get(record.entryId), row = sourceAt(record.sourceId)
        return origin && origin.operation === record.operation && origin.sessionId === record.sessionId
          && origin.sourceId === record.sourceId && origin.scope === record.scope && origin.seq === record.seq && origin.version === record.version
          && row && row.scope === record.scope && row.sessionId === record.sessionId && row.versions[row.seqs.indexOf(record.seq)] === record.version
      })
      const allowed = new Set(records.map(record => record.entryId))
      records = records.map(row => {
        if (!current(row.entryId, allowed)) return row.pending ? { ...row, pending: false } : row
        entryIds.add(row.entryId); sourceIds.add(row.sourceId)
        return row
      })
      return records
    }
    const currentRecords = () => visible().filter(row => entryIds.has(row.entryId))
    const hasRecord = (id: string) => { visible(); return sourceIds.has(id) }
    return { visible, currentRecords, hasRecord, sourceAt, entryIds }
  }
  const projectView = (directory: string, sessionId: string) => {
    const id = key(directory)
    const { sessionIds, permissions, search } = evidence.assert(JSON.stringify([id, sessionId]))
    const value = readBinding(directory, id)
    const access = accessFor(value, sessionId, permissions)
    const { visible, currentRecords, hasRecord, sourceAt, entryIds } = recordView(directory, value, access.authorizedRoot, sessionId, access.boundary)
    const evidenceRecords = recordView(directory, value, access.evidenceRoot, sessionId, access.evidenceBoundary)
    const registered = (id: string, version: string) => {
      const row = sourceAt(id)
      return !!row && revisionOf(JSON.stringify(row)) === version
    }
    const files = (value.sources ?? []).filter(access.authorizedRoot)
    const byId = new Map(files.map(row => [row.id, row]))
    const loaded = new Map<string, KnowledgeDocument | undefined>()
    const read = (file: z.infer<typeof source>) => {
      if (!loaded.has(file.id)) loaded.set(file.id, readSource(value, file))
      return loaded.get(file.id)!
    }
    let publications: Map<string, z.infer<typeof publication>> | undefined
    const validRef = (id: string): boolean => {
      visible()
      if (entryIds.has(id) || byId.has(id)) return true
      const history = sourceAt(id)
      if (history) return !history.automatic || hasRecord(id)
      publications ??= new Map(value.publications?.map(row => [row.id, row]))
      const row = publications.get(id)
      return !!row && !!readPublication(row)
    }
    function readPublication(row: z.infer<typeof publication>): KnowledgeDocument | undefined {
      if (loaded.has(row.id)) return loaded.get(row.id)
      loaded.set(row.id, undefined)
      if (!value.continuity?.enabled) return
      if (!row.roots.length || !row.roots.every((id, index) => {
        const file = byId.get(id)
        if (file) return revisionOf(JSON.stringify(file)) === row.rootVersions[index] && !!read(file)
        return registered(id, row.rootVersions[index]!) && (!sourceAt(id)?.automatic || hasRecord(id))
      }) || !row.refs.every(validRef)) return
      try {
        identity(dirname(join(value.root, row.path)))
        const stat = lstatSync(join(value.root, row.path))
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) return
        const content = readFileSync(join(value.root, row.path), 'utf8')
        if (revisionOf(content) !== row.version) return
        const document: KnowledgeDocument = { kind: 'knowledge', moduleId: basename(directory), root: revisionOf(JSON.stringify([value.identity, value.moduleIdentity, value.generation ?? null])), path: row.path, scope: row.scope, sourceId: row.id, revision: row.version, content }
        loaded.set(row.id, document)
        return document
      } catch { return undefined }
    }
    const documents = (publicationsOnly = false, path?: string) => {
      const result = publicationsOnly ? [] : files.filter(item => access.authorized(item) && (path === undefined || item.path === path)).map(read)
      for (const row of value.publications ?? []) {
        if (path !== undefined && row.path !== path) continue
        const document = readPublication(row)
        if (document) result.push(document)
      }
      return result
    }
    return { ...access, value, visible, currentRecords, hasRecord, evidenceRecords, validRef, registered, sourceAt, documents, sessionIds, search }
  }
  const sources: SoulKnowledgeOwner['sources'] = (directory, sessionId) => {
    const view = projectView(directory, sessionId)
    const histories = view.histories(view.sessionIds).filter(item => {
      if (item.automatic && !view.local(item) && (view.search || !view.evidenceRecords.hasRecord(item.id))) return false
      if (item.seqs.some(seq => !evidence.includes(item.sessionId, seq))) throw new Error('当前证据集合已变化，请结束操作后重新准备')
      return !conflicted(item) && item.seqs.every(seq => {
        const reference = evidence.reference(item.sessionId, seq)
        return reference && (!item.automatic || reference.public)
      })
    })
    return { state: view.project ? 'ready' : 'pending-classification', documents: view.documents(), histories: structuredClone(histories) }
  }
  const tracked = <T>(operation: Promise<T>): Promise<T> => {
    pending.add(operation)
    void operation.then(() => pending.delete(operation), () => pending.delete(operation))
    return operation
  }
  const visibleRecords = (directory: string, sessionId: string) => structuredClone(projectView(directory, sessionId).visible())
  const reconcile = (directory: string, value: Binding) => {
    const operations = new Set(value.records?.map(row => row.operation))
    for (const entry of readSoulLedgerProjection(directory).entries) {
      const origin = entry.origin as unknown as ContinuitySource | undefined
      if (!origin || typeof origin.operation !== 'string' || operations.has(origin.operation)) continue
      const source = indexOf(value).byId.get(origin.sourceId)
      if (!source || source.sessionId !== origin.sessionId || source.versions[source.seqs.indexOf(origin.seq)] !== origin.version || source.scope !== origin.scope) continue
      operations.add(origin.operation)
      ;(value.records ??= []).push({ ...origin, entryId: entry.id, pending: true })
    }
  }
  const bindingHandoff = (directory: string, signal: AbortSignal) => {
    signal.throwIfAborted(); assertActive()
    const current = status(directory)
    if (current.state === 'unavailable') throw new Error('知识库授权不可用：' + current.reason)
    const previous = current.binding
    return {
      signal, bindingRevision: previous?.revision,
      beforeCommit() {
        signal.throwIfAborted(); assertActive()
        const latest = status(directory)
        if (latest.state !== current.state || latest.binding?.revision !== previous?.revision) throw new Error('知识库授权或身份已变化，请重新预览')
      },
      async commit() {
        if (!previous) return
        signal.throwIfAborted(); assertActive()
        const path = relative(directory, previous.root)
        const internal = path === '' || !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
        const rootIdentity = identity(previous.root)
        if (!internal && rootIdentity !== previous.identity) throw new Error('知识库真实身份已变化')
        const next = { ...previous, moduleIdentity: identity(directory), identity: internal ? rootIdentity : previous.identity, assistedIdentity: previous.assistedIdentity ?? previous.moduleIdentity, revision: revisionOf(randomUUID()) }
        assertIdentity(directory, next)
        await saveBinding(revisionOf(key(directory)), next)
      },
    }
  }
  const clearResolvedBacklog = async (directory: string, value: Binding) => {
    try {
      if (owner.pendingCount(directory) !== 0) return
      const roots = new Set(value.participants?.map(row => row.rootSessionId))
      await Promise.all([...roots].map(root => assisted.clearBacklog(JSON.stringify([directory, value.assistedIdentity ?? value.moduleIdentity, root]))))
    } catch { warn?.('Soul 记录变更已保存，积压提醒清理失败。请核对整理状态。') }
  }
  const owner: SoulKnowledgeOwner = {
    bindingState(directory) {
      assertActive()
      const value = table.get(revisionOf(key(directory)))
      if (!value) return 'unbound'
      try { assertIdentity(directory, value); return 'bound' } catch { return 'unavailable' }
    },
    continuityEnabled(directory) {
      assertActive()
      const value = table.get(revisionOf(key(directory)))
      if (!value?.continuity?.enabled) return false
      try { assertIdentity(directory, value); return true } catch { return false }
    },
    hasOverview(moduleId) { return active && boundModuleIds.has(directoryKey(moduleId)) },
    pendingCount(directory) {
      assertActive()
      const value = table.get(revisionOf(key(directory)))
      if (!value?.continuity?.enabled) return
      assertIdentity(directory, value)
      if (!value.records?.length) return 0
      const version = value.revision + ledgerVersion(directory)
      const cached = overviewCounts.get(directory)
      if (cached?.version === version) return cached.pending
      const pending = recordView(directory, value, row => !row.revoked).visible().filter(row => row.pending).length
      if (overviewCounts.size >= 8) overviewCounts.delete(overviewCounts.keys().next().value!)
      overviewCounts.set(directory, { version, pending })
      return pending
    },
    onOverviewChange(listener) { overviewListeners.add(listener); return () => { overviewListeners.delete(listener) } },
    publications(directory, sessionId) { return projectView(directory, sessionId).documents(true) },
    fileEvidence(directory, absolute) {
      assertActive()
      const value = table.get(revisionOf(key(directory)))
      if (!value?.publications?.length) return []
      assertIdentity(directory, value)
      const path = relative(value.root, absolute).split(sep).join('/')
      const row = value.publications.find(item => item.path === path)
      if (!row) return []
      const ids = new Set<string>()
      for (const root of row.roots) {
        const source = indexOf(value).byId.get(root)
        if (source) ids.add(source.sessionId)
      }
      return [...ids]
    },
    readEvidence: evidence.load,
    assisted,
    onChange(listener) { changeListeners.add(listener); return () => { changeListeners.delete(listener) } },
    status(directory, sessionId) {
      const snapshot = status(directory)
      if (snapshot.binding) {
        delete snapshot.binding.legacy
        if (sessionId) snapshot.continuity = continuityStatus(snapshot.binding, sessionId)
      }
      return snapshot
    },
    legacyIds(directory, sessionId) {
      const value = readBinding(directory)
      if (!sessionId || !value.legacy?.length || value.participants?.some(row => row.sessionId === sessionId && row.parent)) return new Set()
      const project = scopeOf(value, sessionId)
      return new Set(value.legacy.filter(row => !row.revoked && (row.scope === 'general' || row.scope === project)).map(row => row.entryId))
    },
    settings(directory, sessionId, cwd) {
      assertActive()
      const stamp = moduleStamp(directory)
      const value = table.get(revisionOf(key(directory)))
      if (value) assertIdentity(directory, value, stamp)
      const projects = value?.projects?.filter(row => row.sessionId === sessionId) ?? []
      const current = projects[0]
      const { enabled, participating } = continuityStatus(value ?? {}, sessionId)
      const writable = !!value?.write.includes('general') && value.write.includes('projects')
      const revision = revisionOf(JSON.stringify([stamp, sessionId, cwd, value?.revision, projects, participating]))
      return {
        bindingRevision: value?.revision,
        view: { revision, cwd, root: value?.root, projects: projects.map(row => row.path), currentProject: current?.path, enabled, participating, writable },
      }
    },
    control(directory, sessionId, permissions) {
      const access = status(directory)
      if (access.state !== 'bound') throw new Error('知识库授权不可用')
      const id = revisionOf(key(directory)), revision = access.consolidationRevision!
      if (controls.get(id)?.revision !== revision) controls.set(id, { revision, token: Symbol() })
      const token = controls.get(id)!.token
      const { root, moduleIdentity, identity: rootIdentity, read, write } = access.binding!
      const authorization = { root, moduleIdentity, identity: rootIdentity, read, write }
      const selected = selectedProjects(access.binding!, sessionId)
      const value = table.get(id)!
      const scope = sessionId && accessFor(value, sessionId, permissions)
      return sourceIds => {
        assertActive()
        if (controls.get(id)?.token !== token) throw new Error('输入、来源、授权或整理版本已变化')
        for (const row of selected) if (projectIdentity(row.path).identity !== row.identity) throw new Error('会话项目身份变化')
        assertIdentity(directory, authorization)
        for (const sourceId of sourceIds ?? []) {
          const source = indexOf(value).byId.get(sourceId)
          if (!source || !scope || !scope.authorized(source) || conflicted(source)) throw new Error('所选证据已失效或未获授权')
        }
      }
    },
    sources,
    importData(directory, request, signal) {
      return tracked(queue.run(key(directory), () => runModuleDataImport(directory, request, bindingHandoff(directory, signal))))
    },
    upgrade(directory, files, request, expectedBindingRevision, signal) {
      return tracked(queue.run(key(directory), () => {
        const handoff = bindingHandoff(directory, signal)
        if ((handoff.bindingRevision ?? null) !== expectedBindingRevision) throw new Error('升级知识库状态已变化，请重新预览')
        return installModulePackage(dirname(directory), files, request, { preserveAssets: true, ...handoff })
      }))
    },
    confirmedLearning(directory, sessionId) { return owner.learning(directory, sessionId, false, true) },
    learning(directory, sessionId, includeInactive = false, confirmedOnly = false) {
      const { value, registered, hasRecord, validRef, sourceAt } = projectView(directory, sessionId)
      if (!includeInactive && !value.continuity?.enabled) return []
      const candidates = confirmedOnly ? value.learning?.filter(row => row.confirmation && (row.layer === 'core' || row.layer === 'locked')) : value.learning
      const learningById = new Map(candidates?.map(row => [row.id, row]))
      const validity = new Map<string, boolean>()
      const valid = (row: z.infer<typeof learning>): boolean => {
        const cached = validity.get(row.id)
        if (cached !== undefined) return cached
        validity.set(row.id, false)
        if (row.previous) {
          const previous = learningById.get(row.previous)
          if (!previous || previous.state !== 'adopted' || !valid(previous)) return false
        }
        if (row.evidence?.some(item => !registered(item.id, item.version))) return false
        if ((row.refs && !row.refs.every(validRef)) || (row.assessment && !row.assessment.counterRefs.every(validRef))) return false
        const result = registered(row.sourceId, row.sourceVersion) && sourceAt(row.sourceId)?.scope === row.scope && hasRecord(row.sourceId)
        validity.set(row.id, result)
        return result
      }
      if (includeInactive) {
        return structuredClone((value.learning ?? []).map(row => valid(row) ? row : { ...row, text: '[来源不可用，学习正文未展示]', ...(row.assessment ? { assessment: { ...row.assessment, reason: '[来源不可用，处理依据未展示]' } } : {}), inactiveReason: '来源撤权、缺失或版本变化；不生效，仅保留审阅元信息' }))
      }
      const rows = (candidates ?? []).filter(row => row.state === 'adopted' && valid(row))
      const replaced = new Set(rows.map(row => row.previous))
      return structuredClone(rows.filter(row => !replaced.has(row.id)))
    },
    learn(directory, sessionId, parsed, signal, assertAuthorized, permissions) {
      return tracked(queue.run(key(directory), async () => {
        signal.throwIfAborted()
        const value = requireBinding(directory)
        if (!value.continuity?.enabled || consolidationRevision(value) !== parsed.expectedRevision) throw new Error('学习版本冲突或持续记忆关闭')
        await prepareProjects(value, signal, sessionId)
        const records = new Map(projectView(directory, sessionId).currentRecords().map(row => [row.entryId, row]))
        const record = records.get(parsed.ref)
        const source = sources(directory, sessionId).histories.find(row => row.id === record?.sourceId)
        if (!source) throw new Error('学习必须引用有效正式记录')
        const session = await loadEvidence(source.sessionId)
        const event = session?.snapshotEvents().find(event => event.seq === record!.seq)
        if (!event || revisionOf(JSON.stringify(event)) !== record!.version) throw new Error('学习原始来源版本已变化')
        const data = (event as unknown as { data: { source?: { kind?: string }; content?: Array<{ type: string; text?: string }> } }).data
        const participant = value.participants?.findLast(row => row.sessionId === source.sessionId)
        const original = data.content?.filter(row => row.type === 'text').map(row => row.text ?? '').join('\n')
        const scopeText = original?.replace(/(?:不|并非|绝非|不是)(?:只|仅仅|仅)?(?:是|限于|限)?(?:这次|本次|暂时|今天|当前任务)|not (?:just |only )(?:this time|temporar\w*)/gi, '')
        const direct = parsed.basis === 'explicit-long-term' && !participant?.parent && event.type === 'user/message' && data.source?.kind === 'user' && typeof scopeText === 'string' && /以后|今后|长期|始终|总是|from now on|always|going forward/i.test(scopeText) && !/这次|本次|暂时|今天|当前任务|just this|this time|temporar/i.test(scopeText) && !/身份|核心|原则|锁定|identity|principle|locked/i.test(original!) && !['core', 'locked'].includes(parsed.layer)
        if (parsed.previous && !owner.learning(directory, sessionId).some(row => row.id === parsed.previous && row.layer === parsed.layer && row.scope === source.scope)) throw new Error('被替换学习不存在或不适用')
        const access = sources(directory, sessionId), dependencies = new Map<string, string>(), roots = new Set<string>(), supporting = new Set<string>(), derivedRefs = new Set<string>()
        const historyAt = evidence.histories(access.histories)
        const refs = [...new Set([parsed.ref, ...(parsed.refs ?? [])])]
        const visit = async (ref: string, support: boolean, trail = new Set<string>()): Promise<void> => {
          if (trail.has(ref)) throw new Error('学习证据循环')
          const derived = value.publications?.find(row => row.id === ref)
          if (derived) {
            if (!access.documents.some(row => row.sourceId === ref)) throw new Error('学习派生来源失效')
            derivedRefs.add(ref)
            for (const child of derived.refs) await visit(child, support, new Set([...trail, ref]))
            return
          }
          const entry = records.get(ref)
          const selected = historyAt(entry?.sourceId ?? ref)
          const origin = selected?.source
          if (!origin || origin.scope !== source.scope) throw new Error('学习证据缺失或范围不一致')
          if (!selected!.valid) throw new Error('学习证据版本变化')
          const originalSession = await loadEvidence(origin.sessionId)
          const events = new Map(originalSession?.snapshotEvents().map(event => [event.seq, event]))
          for (const [index, seq] of origin.seqs.entries()) {
            const event = events.get(seq)
            if (!event || revisionOf(JSON.stringify(event)) !== origin.versions[index]) throw new Error('学习证据版本变化')
            const data = (event as unknown as { data: { id?: string; source?: { kind?: string } } }).data
            if (event.type === 'user/message' && data.source?.kind === 'user' && data.id && !value.participants?.some(row => row.sessionId === origin.sessionId && row.parent)) {
              const root = data.id
              roots.add(root)
              if (support) supporting.add(root)
            }
          }
          dependencies.set(origin.id, revisionOf(JSON.stringify(origin)))
        }
        for (const ref of refs) await visit(ref, true)
        for (const ref of parsed.assessment?.counterRefs ?? []) await visit(ref, false)
        const currentParticipant = value.participants?.findLast(row => row.sessionId === sessionId && row.generation === value.continuity?.generation)
        const rootSession = await loadEvidence(currentParticipant?.rootSessionId ?? sessionId)
        const finalAccess = sources(directory, sessionId)
        const finalHistoryAt = evidence.histories(finalAccess.histories)
        const finalView = projectView(directory, sessionId)
        if (!refs.every(finalView.validRef) || (parsed.assessment && !parsed.assessment.counterRefs.every(finalView.validRef))) throw new Error('学习引用已失效')
        for (const [id, version] of dependencies) {
          const origin = finalHistoryAt(id)
          if (!origin || origin.version !== version || !origin.valid) throw new Error('学习提交证据已变化或撤权')
        }
        for (const ref of derivedRefs) {
          if (!finalAccess.documents.some(item => item.sourceId === ref)) throw new Error('学习提交派生来源已失效')
        }
        if (parsed.previous && !owner.learning(directory, sessionId).some(row => row.id === parsed.previous)) throw new Error('被替换学习已失效')
        const latestInput = rootSession?.snapshotEvents().findLast(event => {
          const data = (event as unknown as { data?: { source?: { kind?: string } } }).data
          return event.type === 'user/message' && data?.source?.kind === 'user'
        }) as unknown as { data?: { id?: string } } | undefined
        if (!currentParticipant || latestInput?.data?.id !== currentParticipant.rootMessageId) throw new Error('新输入已使学习候选失效')
        signal.throwIfAborted(); assertAuthorized?.(); assertActive()
        if (requireBinding(directory).revision !== value.revision) throw new Error('学习提交版本冲突')
        const inferred = parsed.basis === 'inference' && supporting.size >= 2 && parsed.assessment?.decision === 'adopt' && !parsed.assessment.unresolved && !['core', 'locked'].includes(parsed.layer)
        const row = learning.parse({ id: revisionOf(JSON.stringify([refs, parsed.text, parsed.layer, parsed.previous, parsed.assessment])), text: parsed.text, layer: parsed.layer, sourceId: source.id, sourceVersion: revisionOf(JSON.stringify(source)), scope: source.scope, evidence: [...dependencies].map(([id, version]) => ({ id, version })), roots: [...roots], refs, ...(parsed.assessment ? { assessment: parsed.assessment } : {}), state: permissions?.learn !== 'candidate' && (direct || inferred) ? 'adopted' : 'candidate', ...(parsed.previous ? { previous: parsed.previous } : {}) })
        if (value.learning?.some(item => item.id === row.id)) return value.learning.find(item => item.id === row.id)!
        await saveBinding(revisionOf(key(directory)), { ...value, learning: [...(value.learning ?? []), row], revision: revisionOf(randomUUID()) })
        return row
      }))
    },
    async withProject(scopes, signal, callback) {
      return owner.withEvidence(scopes.map(scope => ({ ...scope, sessionIds: [] })), signal, () => callback())
    },
    async withEvidence(scopes, signal, callback) {
      assertActive(); signal?.throwIfAborted()
      const selections = []
      for (const { directory, sessionId, sessionIds: requested, permissions, search } of scopes) {
        if (!sessionId) throw new Error('证据操作缺少真实会话')
        const value = readBinding(directory)
        await prepareProjects(value, signal, sessionId)
        const access = accessFor(value, sessionId, permissions)
        const sessionIds = requested && new Set(requested)
        const live = [sessionId, access.participant?.rootSessionId ?? sessionId].filter(id => !sessionIds || sessionIds.has(id))
        const histories = access.histories(sessionIds)
        const roots = search && new Set(value.publications?.flatMap(row => row.roots))
        selections.push({ key: JSON.stringify([key(directory), sessionId]), sessionId, sessionIds, permissions, search,
          histories: roots ? histories.filter(row => !row.automatic || access.local(row) || roots.has(row.id)) : histories, live })
      }
      return evidence.run(selections, signal, () => { signal?.throwIfAborted(); return callback(evidence.verify) })
    },
    evidenceRecord(directory, sessionId, entryId) {
      return projectView(directory, sessionId).evidenceRecords.visible().find(row => row.entryId === entryId)
    },
    records: visibleRecords,
    pendingPage(scope, { limit, cursor }, signal, verify) {
      const { directory, sessionId } = scope
      return owner.withProject([scope], signal, () => tracked(queue.run(key(directory), () => {
        signal.throwIfAborted()
        verify()
        const view = projectView(directory, sessionId)
        if (!view.value.continuity?.enabled) throw new Error('持续记忆未启用，请通过 status 查看启用指引')
        const ids = view.visible().filter(row => row.pending).map(row => row.entryId)
        return pendingPage(directory, sessionId, ids, consolidationRevision(view.value), limit, cursor)
      })))
    },
    pendingEntryIds(directory, sessionId, ids) {
      const { value, participant, visible } = projectView(directory, sessionId)
      if (!value.continuity?.enabled || participant?.generation !== value.continuity.generation || !participant.rootMessageId) return []
      return visible().filter(row => row.pending && row.sessionId === sessionId
        && row.rootMessageId === participant.rootMessageId && ids.has(row.entryId)).map(row => row.entryId)
    },
    async consolidate(directory, sessionId, request, signal, assertAuthorized, permissions) {
      signal.throwIfAborted(); assertAuthorized?.()
      const value = requireBinding(directory), access = sources(directory, sessionId)
      const id = revisionOf(JSON.stringify([sessionId, request.expectedRevision, request.text, request.refs]))
      const prior = value.publications?.find(row => row.id === id)
      const revision = consolidationRevision(value)
      if (!prior && (!value.continuity?.enabled || revision !== request.expectedRevision)) throw new Error('整理版本冲突或持续记忆已关闭')
      const records = projectView(directory, sessionId).currentRecords()
      const progress = (processed: number, version = revision) => permissions?.overview && permissions.memory !== 'none'
        ? { processed, remaining: records.filter(row => row.pending).length - processed, consolidationRevision: version }
        : { processed }
      if (prior) return { state: access.documents.some(row => row.sourceId === id) ? 'published' : 'inactive', candidateId: id, ...progress(0) }
      const available = new Set([...access.documents.map(row => row.sourceId), ...access.histories.map(row => row.id)])
      const roots = new Set<string>(), scopes = new Set<string>(), processed = new Set<string>()
      for (const ref of request.refs) {
        const entry = records.find(row => row.entryId === ref)
        const derived = value.publications?.find(row => row.id === ref && available.has(row.id))
        const original = [...(value.sources ?? []), ...(value.histories ?? [])].find(row => row.id === ref && available.has(row.id))
        if (original && 'automatic' in original && original.automatic && !records.some(row => row.sourceId === original.id)) throw new Error('自动会话材料须先登记稳定条目再整理')
        if (entry) { roots.add(entry.sourceId); scopes.add(entry.scope); if (entry.pending) processed.add(entry.entryId) }
        else if (derived) { derived.roots.forEach(root => roots.add(root)); scopes.add(derived.scope) }
        else if (original) { roots.add(original.id); scopes.add(original.scope) }
        else throw new Error('整理引用不存在、未发布、循环或已失效')
      }
      if (!processed.size) return { state: 'no-work', ...progress(0) }
      const project = scopeOf(value, sessionId)
      scopes.delete('general')
      const scope = scopes.size === 1 ? [...scopes][0]! : 'general'
      const area = scope === 'general' ? 'general' : 'projects'
      if (!value.write.includes(area)) throw new Error('整理目标区域未授权写入')
      const verify = async () => {
        signal.throwIfAborted(); assertAuthorized?.(); assertActive()
        const current = requireBinding(directory)
        if (consolidationRevision(current) !== request.expectedRevision || scopeOf(current, sessionId) !== project) throw new Error('整理版本、输入或授权已变化')
        const currentAccess = sources(directory, sessionId)
        const allowed = new Set([...currentAccess.documents.map(row => row.sourceId), ...currentAccess.histories.map(row => row.id)])
        if (![...roots].every(root => allowed.has(root))) throw new Error('整理证据已失效')
        const historyRoots = currentAccess.histories.filter(row => roots.has(row.id))
        const participant = current.participants?.findLast(row => row.sessionId === sessionId && row.generation === current.continuity?.generation)
        for (const source of historyRoots) await loadEvidence(source.sessionId)
        await loadEvidence(sessionId)
        const session = await loadEvidence(participant?.rootSessionId ?? sessionId)
        const historyAt = evidence.histories(historyRoots)
        for (const source of historyRoots) {
          if (!historyAt(source.id)?.valid) throw new Error('整理原始事件版本已变化')
        }
        const finalAccess = sources(directory, sessionId)
        const finalAllowed = new Set([...finalAccess.documents.map(row => row.sourceId), ...finalAccess.histories.map(row => row.id)])
        if (![...roots].every(root => finalAllowed.has(root))) throw new Error('整理来源版本或授权已变化')
        const latestInput = session?.snapshotEvents().findLast(event => {
          const data = (event as unknown as { data?: { source?: { kind?: string } } }).data
          return event.type === 'user/message' && data?.source?.kind === 'user'
        }) as unknown as { data?: { id?: string } } | undefined
        if (!participant || latestInput?.data?.id !== participant.rootMessageId) throw new Error('新输入已使整理候选失效')
        if (!request.refs.every(projectView(directory, sessionId).validRef)) throw new Error('整理引用已变化')
        signal.throwIfAborted(); assertAuthorized?.(); assertActive()
        if (requireBinding(directory).revision !== current.revision) throw new Error('整理提交版本冲突')
      }
      await verify()
      const path = area + '/soul-publication-' + id + '.md', absolute = join(value.root, path)
      identity(dirname(absolute))
      assertWritableRoot(value.root)
      try { writeFileSync(absolute, request.text, { flag: 'wx', encoding: 'utf8' }) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        const stat = lstatSync(absolute)
        if (!stat.isFile() || stat.isSymbolicLink() || readFileSync(absolute, 'utf8') !== request.text) throw new Error('候选版本已被替换，不能覆盖')
      }
      try {
        return await tracked(queue.run(key(directory), async () => {
          await verify()
          if (readFileSync(absolute, 'utf8') !== request.text || lstatSync(absolute).isSymbolicLink()) throw new Error('候选正文版本已变化')
          const next = structuredClone(requireBinding(directory))
          const row = { id, path, scope, version: revisionOf(request.text), roots: [...roots], rootVersions: [...roots].map(id => revisionOf(JSON.stringify([...(next.sources ?? []), ...(next.histories ?? [])].find(source => source.id === id)))), refs: [...request.refs] }
          ;(next.publications ??= []).push(row)
          for (const record of next.records ?? []) if (processed.has(record.entryId)) record.pending = false
          next.revision = revisionOf(randomUUID())
          signal.throwIfAborted(); assertActive(); assertAuthorized?.()
          const newRevision = await saveBinding(revisionOf(key(directory)), next)
          await clearResolvedBacklog(directory, next)
          return { state: 'published', candidateId: id, revision: next.revision, reference: row, ...progress(processed.size, newRevision) }
        }))
      } catch (error) { return { state: 'candidate', candidateId: id, path, persisted: true, active: false, error: String(error), recovery: '候选已保存但未生效；使用同一正文、引用及预期版本重验，不能覆盖新版本' } }
    },
    recording(directory, sessionId) {
      const view = projectView(directory, sessionId), records = view.visible()
      const ids = new Set(records.map(row => row.entryId))
      const raw = readSoulLedgerProjection(directory).entries.filter(entry => {
        const origin = entry.origin as unknown as ContinuitySource | undefined
        return origin && view.sourceAt(origin.sourceId)
      })
      return { persisted: raw.length, pending: records.filter(row => row.pending).length, derivedFailed: raw.filter(entry => !ids.has(entry.id)).length }
    },
    observe(directory, sessionId, eventSeq, parentSessionId, assertAuthorized, attached, cwd, parentAccess) {
      return tracked(queue.run(key(directory), async () => {
        const value = readBinding(directory), control = value.continuity
        if (!control?.enabled) return
        await prepareProjects(value, undefined, sessionId)
        const session = await evidence.loadRaw(sessionId)
        if (!session) throw new Error('真实会话不可读取')
        const events = session.snapshotEvents()
        const priorParticipant = value.participants?.find(row => row.sessionId === sessionId && row.generation === control.generation)
        const observationKey = JSON.stringify([key(directory), control.generation, sessionId])
        const cursor = Math.max(priorParticipant?.cursor ?? -1, observationCursors.get(observationKey) ?? -1)
        if (priorParticipant && !attached && (events.at(-1)?.seq ?? -1) <= cursor) return
        const next = { ...value, projects: value.projects?.slice(), participants: value.participants?.map(row => row === priorParticipant ? { ...row, grants: row.grants.slice(), evidenceGrants: row.evidenceGrants?.slice() } : row) }
        let participant = next.participants?.find(row => row.sessionId === sessionId && row.generation === control.generation)
        if (!parentSessionId && !next.projects?.some(row => row.sessionId === sessionId) && cwd) {
          try {
            const current = await projects.prepare(cwd)
            ;(next.projects ??= []).push({ sessionId, ...current })
            if (participant) participant.scope = current.identity
          } catch {}
        }
        if (participant && attached && eventSeq !== undefined) participant.cursor = Math.max(participant.cursor, eventSeq - 1)
        if (!participant) {
          const parent = parentSessionId && next.participants?.find(row => row.sessionId === parentSessionId && row.generation === control.generation)
          const scope = parent ? parent.scope : scopeOf(next, sessionId) ?? 'general'
          if (parentSessionId && !parent) return
          const boundary = eventSeq === undefined ? events.reduce((max, row) => Math.max(max, row.seq), -1) : eventSeq - 1
          participant = { sessionId, scope, generation: control.generation, boundary, cursor: boundary, grants: [], rootSessionId: sessionId }
          if (parent) {
            const access = accessFor(value, parent.sessionId, parentAccess)
            const count = value.records?.length ?? 0
            participant.parent = parent.sessionId
            participant.rootSessionId = parent.rootSessionId
            participant.rootMessageId = parent.rootMessageId
            participant.recordBoundary = access.boundary ?? count
            participant.evidenceBoundary = access.evidenceBoundary ?? count
            participant.evidenceGrants = []
            for (const item of value.sources ?? []) if (access.authorized(item)) participant.grants.push(item.id)
            const recorded = indexOf(value).recorded
            for (const item of value.histories ?? []) {
              if (item.automatic && !recorded.has(item.id) || conflicted(item)) continue
              if (access.authorized(item)) participant.grants.push(item.id)
              if (access.evidenceRoot(item) && access.allowedSource(item)) participant.evidenceGrants.push(item.id)
            }
          }
          const priorTask = next.participants?.findLast(row => row.sessionId === sessionId && row.parent)
          if (priorTask) {
            if (priorTask.scope !== scope || priorTask.parent !== parentSessionId) return
            const priorGrants = new Set(priorTask.grants)
            const priorEvidence = new Set(priorTask.evidenceGrants ?? priorTask.grants)
            participant.recordBoundary = Math.min(participant.recordBoundary!, priorTask.recordBoundary ?? Infinity)
            participant.evidenceBoundary = Math.min(participant.evidenceBoundary!, priorTask.evidenceBoundary ?? priorTask.recordBoundary ?? Infinity)
            participant.grants = participant.grants.filter(id => priorGrants.has(id))
            participant.evidenceGrants = participant.evidenceGrants!.filter(id => priorEvidence.has(id))
            participant.rootSessionId = priorTask.rootSessionId
            participant.rootMessageId = priorTask.rootMessageId
          }
          ;(next.participants ??= []).push(participant)
          if (parent) {
            const project = currentProject(value, parent.sessionId)
            if (project) next.projects = [{ ...project, sessionId }, ...(next.projects ?? []).filter(row => row.sessionId !== sessionId)]
          }
        }
        if (participant.parent) {
          const parent = next.participants?.find(row => row.sessionId === participant!.parent && row.generation === control.generation)
          if (!parent) return
        }
        participant.cursor = Math.max(participant.cursor, cursor)
        const added = new Set<string>()
        let offset = events.length
        while (offset > 0 && events[offset - 1]!.seq > participant.cursor) offset--
        const delta = events.slice(offset)
        const projection = createRetrievalEventProjection()(delta.some(event => event.type === 'tool/result')
          ? [...events.slice(0, offset).filter(event => event.type === 'tool/call'), ...delta] : delta)
        for (const event of delta) {
          participant.cursor = event.seq
          const data = (event as unknown as { data: { id?: string; source?: { kind?: string } } }).data
          if (!data || event.time === undefined || event.time < control.enabledAt) continue
          if (!participant.parent && event.type === 'user/message' && data.source?.kind === 'user' && typeof data.id === 'string') participant.rootMessageId = data.id
          if (!projection.contents.has(event.seq)) continue
          const id = revisionOf(JSON.stringify([value.generation, sessionId, data.id ?? event.seq]))
          if (indexOf(value).byId.has(id) || added.has(id)) continue
          if (!added.size) next.histories = value.histories?.slice()
          added.add(id)
          ;(next.histories ??= []).push({ id, sessionId, seqs: [event.seq], versions: [retrievalEventRevision(event)], scope: participant.scope, revoked: false, automatic: true })
          participant.grants.push(id)
          participant.evidenceGrants?.push(id)
        }
        if (priorParticipant && !attached && next.histories?.length === value.histories?.length
          && participant.rootMessageId === priorParticipant.rootMessageId && next.projects?.length === value.projects?.length
          && !delta.some(event => event.type === 'command/run' || event.type === 'command/done')) {
          observationCursors.set(observationKey, participant.cursor)
          return
        }
        next.records = value.records?.slice()
        reconcile(directory, next)
        if (readBinding(directory).revision !== value.revision) throw new Error('知识来源版本已变化')
        assertActive(); assertAuthorized?.()
        if (next.records?.length !== value.records?.length) next.revision = revisionOf(randomUUID())
        await saveBinding(revisionOf(key(directory)), next)
        observationCursors.set(observationKey, participant.cursor)
      }))
    },
    record(directory, sessionId, operation, commit, signal) {
      return tracked(queue.run(key(directory), async () => {
        signal.throwIfAborted()
        const value = requireBinding(directory), participant = value.participants?.find(row => row.sessionId === sessionId && row.generation === value.continuity?.generation)
        if (!value.continuity?.enabled || !participant) throw new Error(continuityStatus(value, sessionId).guidance)
        await prepareProjects(value, signal, sessionId)
        const allowed = sources(directory, sessionId).histories
        const session = await loadEvidence(sessionId)
        const events = session?.snapshotEvents() ?? []
        const eventsBySeq = new Map(events.map(event => [event.seq, event]))
        const source = allowed.findLast(row => {
          if (row.sessionId !== sessionId || !participant.grants.includes(row.id)) return false
          const event = eventsBySeq.get(row.seqs[0]!)
          if (!event) return false
          const data = (event as unknown as { data?: { id?: string; source?: { kind?: string } } }).data
          return event.type === 'user/message' && (participant.parent || data?.source?.kind === 'user' && data.id === participant.rootMessageId)
        })
        if (!source) throw new Error('缺少当前已授权真实来源')
        const event = eventsBySeq.get(source.seqs[0]!)
        if (!event || event.time === undefined || revisionOf(JSON.stringify(event)) !== source.versions[0]) throw new Error('原始事件版本已变化')
        signal.throwIfAborted(); assertActive()
        if (requireBinding(directory).revision !== value.revision) throw new Error('知识来源版本已变化')
        const origin = { operation, sourceId: source.id, sessionId, seq: event.seq, time: event.time, version: source.versions[0]!, scope: source.scope, rootSessionId: participant.rootSessionId, ...(participant.rootMessageId ? { rootMessageId: participant.rootMessageId } : {}) }
        const result = commit(origin)
        try {
          const next = structuredClone(requireBinding(directory))
          reconcile(directory, next)
          next.revision = revisionOf(randomUUID())
          signal.throwIfAborted(); assertActive()
          await saveBinding(revisionOf(key(directory)), next)
          if (result.entry.type === 'invalidate') await clearResolvedBacklog(directory, next)
          const actualOperation = (result.entry.origin as ContinuitySource | undefined)?.operation ?? operation
          const record = next.records?.find(row => row.operation === actualOperation)
          if (!record) throw new Error('原始条目未能关联有效来源')
          return { ...result, persisted: true, reference: record, derived: { state: 'pending' } }
        } catch (error) { return { ...result, persisted: true, derived: { state: 'failed', error: String(error), recovery: '原始记录已保存；恢复会补登记，不要重放事实' } } }
      }))
    },
    assertFile(directory, absolute, sessionId, write = false) {
      assertActive()
      const local = relative(directory, absolute).split('\\').join('/').toLowerCase()
      if (table.get(revisionOf(key(directory))) && (isProtectedDataPath(local) || local === 'data/.soul/self.md')) throw new Error('旧账本及SELF诊断快照待归类，不能经普通文件入口使用')
      const managed = [...table.entries()].map(([, value]) => value).filter(value => {
        const path = relative(value.root, absolute)
        return path === '' || path !== '..' && !path.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) && !isAbsolute(path)
      })
      if (!managed.length) return
      const raw = table.get(revisionOf(key(directory)))
      if (!raw || !managed.some(value => value.directory === raw.directory)) throw new Error('受管知识资料不属于当前模块授权')
      const path = relative(raw.root, absolute).split('\\').join('/')
      if (!sessionId || write || !projectView(directory, sessionId).documents(false, path).length) throw new Error('受管知识资料未授权，不能经通用文件工具访问')
    },
    bind(directory, root, sessionId, cwd, signal, assertAuthorized) {
      const id = key(directory)
      return tracked(queue.run(id, async () => {
        const check = () => { signal.throwIfAborted(); assertActive() }
        check()
        assertAuthorized()
        const previous = table.get(revisionOf(id)) ? requireBinding(directory) : undefined
        const target = prepareTarget(directory, { moduleId: basename(directory), action: 'preview', root, write: ['general', 'projects'] })
        const value = await inspectTarget(id, directory, target, check, true)
        if (previous && value.snapshot.identity !== previous.identity) throw new Error('已有知识库绑定，不能覆盖原授权')
        const next: ProjectState = previous ?? {}
        await selectProject(next, sessionId, cwd, signal)
        enableContinuity(next)
        await joinContinuity(next, sessionId, signal)
        check()
        assertAuthorized()
        if (moduleStamp(directory) !== target.stamp) throw stalePreview()
        const committed = commitTarget(directory, target, value, previous)
        await saveBinding(revisionOf(id), { ...committed, projects: next.projects, participants: next.participants, continuity: next.continuity })
      }))
    },
    async manage(directory, request, sessionId, signal, assertAuthorized) {
      const operation = queue.run(key(directory), async () => {
        signal.throwIfAborted()
        const value = requireBinding(directory)
        if (!sessionId || request.moduleId !== basename(directory)) throw new Error('知识来源操作缺少真实会话或模块主语')
        if (!['project', 'revoke', 'disable', 'learning-forget', 'learning-withdraw'].includes(request.action)) await prepareProjects(value, signal, sessionId)
        const legacy = typeof request.action === 'string' && request.action.startsWith('legacy-')
        if (!legacy && Object.keys(request).some(field => !['moduleId', 'action', 'expectedRevision', 'path', 'scope', 'projectDirectory', 'sourceId', 'sessionId', 'seqs'].includes(field))) throw new Error('知识来源请求含未知字段')
        if (request.action === 'learning-list') return { learning: owner.learning(directory, sessionId, true), active: owner.learning(directory, sessionId), revision: value.revision }
        if (request.action === 'sources') return { ...sources(directory, sessionId), registrations: [...(value.sources ?? []), ...(value.histories ?? [])], pending: value.read.filter(path => !value.sources?.some(item => item.path === path)), project: currentProject(value, sessionId) ?? null, projects: value.projects?.filter(row => row.sessionId === sessionId) ?? [], revision: value.revision }
        if (!legacy && request.expectedRevision !== value.revision && request.action !== 'source-preview') throw new Error('知识库状态版本冲突，请重新查询')
        const next = legacy ? requireBinding(directory) : structuredClone(value)
        if (legacy) {
          if (!assertAuthorized || value.participants?.some(row => row.sessionId === sessionId && row.parent)) throw new Error('仅允许用户在主会话中管理旧账')
          if (next.revision !== value.revision) throw new Error('知识库状态版本冲突，请重新查询')
          assertAuthorized()
          const result = manageLegacy(request, { directory, stamp: moduleStamp(directory), sessionId, project: scopeOf(value, sessionId), binding: next, previews })
          if (result.response) return result.response
          next.legacy = result.legacy
        } else if (['learning-confirm', 'learning-forget', 'learning-withdraw'].includes(request.action)) {
          if (value.participants?.findLast(row => row.sessionId === sessionId)?.parent) throw new Error('子任务不能确认或管理用户学习')
          const row = next.learning?.find(row => row.id === request.sourceId)
          const manageable = request.action === 'learning-confirm' ? sources(directory, sessionId).histories : value.histories ?? []
          if (!row || !manageable.some(source => source.id === row.sourceId && source.scope === row.scope)) throw new Error('学习不存在或当前无权管理')
          if (request.action === 'learning-confirm') {
            if (row.state !== 'candidate') throw new Error('只有候选可以确认')
            if (owner.learning(directory, sessionId, true).find(item => item.id === row.id)?.inactiveReason) throw new Error('学习依赖证据已失效')
            const available = new Set(manageable.map(item => item.id))
            if (row.evidence?.some(item => !available.has(item.id))) throw new Error('学习依赖原始证据不可用')
            const source = value.histories!.find(source => source.id === row.sourceId)!
            await loadEvidence(source.sessionId)
            const selected = evidence.histories([source])(source.id)!
            if (selected.version !== row.sourceVersion || !selected.valid) throw new Error('学习证据已变化')
            row.state = 'adopted'
            row.confirmation = { sessionId, revision: value.revision }
          } else {
            row.state = request.action === 'learning-forget' ? 'forgotten' : 'withdrawn'
            const disabled = new Set([row.id])
            for (const item of next.learning ?? []) if (item.previous && disabled.has(item.previous)) { item.state = row.state; disabled.add(item.id) }
          }
        } else if (request.action === 'enable' || request.action === 'disable') {
          next.directory = canonicalDirectory(directory)
          if (request.action === 'enable') enableContinuity(next)
          else next.continuity = { enabled: false, enabledAt: Date.now(), generation: randomUUID() }
          await joinContinuity(next, sessionId, signal)
        } else if (request.action === 'project') {
          if (!request.projectDirectory) throw new Error('必须明确选择项目目录')
          await selectProject(next, sessionId, request.projectDirectory, signal)
          await joinContinuity(next, sessionId, signal)
        } else if (request.action === 'revoke') {
          const selected = [...(next.sources ?? []), ...(next.histories ?? [])].find(item => item.id === request.sourceId)
          if (!selected) throw new Error('来源不存在')
          selected.revoked = true
        } else if (request.action === 'source-preview' || request.action === 'source-confirm') {
          if ((!request.path && !request.sessionId) || (request.path && request.sessionId) || !['general', 'project'].includes(request.scope ?? '')) throw new Error('必须明确选择资料或会话与通用或项目归属')
          const scope = request.scope === 'general' ? 'general' : scopeOf(value, sessionId)
          if (!scope) throw new Error('会话尚未绑定项目')
          if (request.sessionId) {
            if (typeof request.sessionId !== 'string' || request.sessionId.length > 256 || !Array.isArray(request.seqs) || !request.seqs.length || request.seqs.length > 1000 || request.seqs.some(seq => !Number.isSafeInteger(seq) || seq < 0)) throw new Error('历史范围必须明确选择真实事件')
            const session = await evidence.loadRaw(request.sessionId, signal)
            if (!session || session.id !== request.sessionId) throw new Error('历史范围必须明确选择真实事件')
            const events = session.snapshotEvents(), eventsBySeq = new Map(events.map(event => [event.seq, event]))
            if (request.seqs.some(seq => !eventsBySeq.has(seq)) || new Set(request.seqs).size !== request.seqs.length) throw new Error('历史范围必须明确选择真实事件')
            const selectedSeqs = new Set(request.seqs)
            const selectedEvents = request.seqs.map(seq => eventsBySeq.get(seq)!)
            const item = { id: revisionOf(JSON.stringify([request.sessionId, request.seqs])), sessionId: request.sessionId, seqs: request.seqs, versions: selectedEvents.map(event => revisionOf(JSON.stringify(event))), scope, revoked: false }
            const revision = revisionOf(JSON.stringify([value.revision, sessionId, item, events.filter(event => selectedSeqs.has(event.seq))]))
            const previewKey = key(directory) + ':' + sessionId
            if (request.action === 'source-preview') { previews.set(previewKey, revision); return { state: 'source-preview', source: item, revision, expectedRevision: value.revision } }
            if (previews.get(previewKey) !== revision || requireBinding(directory).revision !== value.revision) throw new Error('来源预览失效，请重新预览')
            next.histories = [...(next.histories ?? []).filter(row => row.id !== item.id), item]
            previews.delete(previewKey)
          } else {
          if (!request.path) throw new Error('缺少资料路径')
          if (request.path.split('/').some(part => part.startsWith('soul-publication-'))) throw new Error('候选资料只能经受控发布纳入')
          safePath(request.path)
          if (!value.read.includes(request.path)) throw new Error('来源不在已确认读取范围')
          identity(dirname(join(value.root, request.path)))
          const stat = lstatSync(join(value.root, request.path))
          if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error('知识来源不可读取')
          const content = readFileSync(join(value.root, request.path))
          const item = { id: revisionOf(JSON.stringify([value.identity, request.path])), path: request.path, scope, version: revisionOf(new TextDecoder('utf-8', { fatal: true }).decode(content)), revoked: false }
          readSource(value, item)
          const revision = revisionOf(JSON.stringify([value.revision, sessionId, item]))
          const previewKey = key(directory) + ':' + sessionId
          if (request.action === 'source-preview') { previews.set(previewKey, revision); return { state: 'source-preview', source: item, revision, expectedRevision: value.revision } }
          if (previews.get(previewKey) !== revision) throw new Error('来源预览失效，请重新预览')
          next.sources = [...(next.sources ?? []).filter(row => row.path !== item.path), item]
          previews.delete(previewKey)
          }
        } else throw new Error('知识来源操作无效')
        if (requireBinding(directory).revision !== value.revision) throw new Error('知识库状态版本冲突，请重新查询')
        next.revision = revisionOf(randomUUID())
        signal.throwIfAborted(); assertActive(); assertAuthorized?.()
        await saveBinding(revisionOf(key(directory)), next)
        if (request.action === 'revoke') await clearResolvedBacklog(directory, next)
        return { state: 'persisted', revision: next.revision }
      })
      pending.add(operation)
      void operation.then(() => pending.delete(operation), () => pending.delete(operation))
      return operation
    },
    async preview(directory, request, signal) {
      signal.throwIfAborted(); assertActive()
      const target = prepareTarget(directory, request), id = key(directory)
      const preview: { revision?: string; metadataRevision?: string } = {}
      bindingPreviews.set(id, preview)
      const check = () => {
        signal.throwIfAborted(); assertActive()
        if (bindingPreviews.get(id) !== preview) throw stalePreview()
      }
      const operation = (async () => {
        const value = await inspectTarget(id, directory, target, check)
        const digests = value.selected.length ? await digestSelection(target.root, value.selected, check) : []
        if (value.selected.length && (await inspectTarget(id, directory, target, check)).metadataRevision !== value.metadataRevision) throw stalePreview()
        check()
        const { root, read, write } = target
        const { snapshot, metadataRevision } = value
        const revision = revisionOf(JSON.stringify([metadataRevision, digests]))
        Object.assign(preview, { metadataRevision, revision })
        return { state: 'preview', root, read, write, snapshot, revision, create: [...(snapshot.identity ? [] : [root]), ...write.filter(path => !snapshot.entries.some(item => item.path === path))], protected: ['ledger', 'SELF', 'AGENTS.md', 'CLAUDE.md', '.soul', '.runtime', '未知文件不授权、不搬迁、不覆盖'], scopes: { general: '通用资料', projects: '项目资料：接入本身不授予跨项目使用权限' } }
      })()
      pending.add(operation)
      try { return await operation } finally {
        pending.delete(operation)
        if (!preview.revision && bindingPreviews.get(id) === preview) bindingPreviews.delete(id)
      }
    },
    confirm(directory, request, signal) {
      const id = key(directory), preview = bindingPreviews.get(id)
      const check = () => {
        signal.throwIfAborted(); assertActive()
        if (!preview?.revision || request.expectedRevision !== preview.revision || bindingPreviews.get(id) !== preview) throw stalePreview()
      }
      const operation = queue.run(id, async () => {
        check()
        const target = prepareTarget(directory, request)
        const value = await inspectTarget(id, directory, target, check)
        if (preview?.metadataRevision !== value.metadataRevision) throw stalePreview()
        const digests = value.selected.length ? await digestSelection(target.root, value.selected, check) : []
        if (preview.revision !== revisionOf(JSON.stringify([value.metadataRevision, digests]))) throw stalePreview()
        if (value.selected.length && (await inspectTarget(id, directory, target, check)).metadataRevision !== value.metadataRevision) throw stalePreview()
        check()
        const next = commitTarget(directory, target, value)
        signal.throwIfAborted(); assertActive()
        await saveBinding(revisionOf(key(directory)), next)
        if (bindingPreviews.get(id) === preview) bindingPreviews.delete(id)
        return status(directory, target.stamp)
      })
      pending.add(operation)
      void operation.then(() => pending.delete(operation), () => pending.delete(operation))
      return operation
    },
    async dispose() {
      active = false
      evidence.dispose()
      projects.dispose()
      controls.clear()
      for (const listener of changeListeners) { try { listener() } catch {} }
      notifyOverview(); overviewListeners.clear(); changeListeners.clear(); previews.clear(); bindingPreviews.clear()
      await Promise.allSettled(pending); await conflictDomain.close(); await assisted.dispose(); await domain.close()
    },
  }
  const learn = owner.learn, record = owner.record, consolidate = owner.consolidate, manage = owner.manage, observe = owner.observe
  const writingScope = (directory: string, sessionId: string, refs: readonly string[], learningId?: string) => {
    const value = readBinding(directory), { byId } = indexOf(value)
    const participant = value.participants?.findLast(row => row.sessionId === sessionId)
    const ids = new Set([sessionId, participant?.rootSessionId ?? sessionId])
    const addSource = (id: string) => {
      const source = byId.get(id)
      if (source) ids.add(source.sessionId)
    }
    for (const ref of refs) {
      const record = value.records?.find(row => row.entryId === ref)
      const publication = value.publications?.find(row => row.id === ref)
      if (publication) publication.roots.forEach(addSource)
      else addSource(record?.sourceId ?? ref)
    }
    const visited = new Set<string>()
    while (learningId && !visited.has(learningId)) {
      visited.add(learningId)
      const row = value.learning?.find(item => item.id === learningId)
      if (!row) break
      addSource(row.sourceId)
      for (const item of row.evidence ?? []) addSource(item.id)
      learningId = row.previous
    }
    return { directory, sessionId, sessionIds: [...ids] }
  }
  owner.learn = async (directory, sessionId, request, signal, assertAuthorized, permissions) => {
    signal.throwIfAborted(); assertAuthorized?.()
    const parsed = z.object({ text: z.string().min(1).max(2048), layer: learning.shape.layer, ref: z.string(), refs: z.array(z.string()).max(200).optional(), assessment: assessment.optional(), expectedRevision: z.string(), basis: z.enum(['explicit-long-term', 'inference']).default('inference'), previous: z.string().optional() }).strict().parse(request)
    const scope = writingScope(directory, sessionId, [parsed.ref, ...(parsed.refs ?? []), ...(parsed.assessment?.counterRefs ?? [])], parsed.previous)
    return owner.withEvidence([{ ...scope, permissions }], signal, () => learn(directory, sessionId, parsed, signal, assertAuthorized, permissions))
  }
  owner.record = (directory, sessionId, operation, commit, signal, permissions) => owner.withEvidence([{ directory, sessionId, sessionIds: [sessionId], permissions: permissions && { ...permissions, evidence: 'global' } }], signal, () => record(directory, sessionId, operation, commit, signal))
  owner.consolidate = async (directory, sessionId, request, signal, assertAuthorized, permissions) => {
    signal.throwIfAborted(); assertAuthorized?.()
    if (typeof request.text !== 'string' || !request.text.trim() || Buffer.byteLength(request.text) > 1024 * 1024 || !Array.isArray(request.refs) || !request.refs.length || request.refs.length > 200 || request.refs.some(ref => typeof ref !== 'string' || ref.length > 256) || typeof request.expectedRevision !== 'string') throw new Error('整理正文或引用非法、缺失或超限')
    const scope = await queue.run(key(directory), () => writingScope(directory, sessionId, request.refs))
    return owner.withEvidence([{ ...scope, permissions }], signal, () => consolidate(directory, sessionId, request, signal, assertAuthorized, permissions))
  }
  owner.manage = async (directory, request, sessionId, signal, assertAuthorized) => {
    const run = () => manage(directory, request, sessionId, signal, assertAuthorized)
    if (request.action === 'learning-list') return owner.withProject([{ directory, sessionId }], signal, run)
    if (request.action === 'learning-confirm') return owner.withEvidence([writingScope(directory, sessionId, [], request.sourceId)], signal, run)
    if (request.action === 'sources') return owner.withEvidence([{ directory, sessionId }], signal, run)
    return run()
  }
  owner.observe = (directory, sessionId, eventSeq, parentSessionId, assertAuthorized, attached, cwd, parentAccess) => parentSessionId
    ? owner.withProject([{ directory, sessionId: parentSessionId, permissions: parentAccess }], undefined, () => observe(directory, sessionId, eventSeq, parentSessionId, assertAuthorized, attached, cwd, parentAccess))
    : observe(directory, sessionId, eventSeq, parentSessionId, assertAuthorized, attached, cwd)
  for (const [id, value] of table.entries()) {
    boundModuleIds.add(directoryKey(basename(value.directory)))
    try {
      indexOf(value)
      const next = structuredClone(requireBinding(value.directory))
      for (const path of new Set(next.projects?.map(row => row.path))) {
        try { await projects.prepare(path) } catch {}
      }
      let migrated = false
      for (const participant of next.participants ?? []) {
        if (!participant.parent || participant.recordBoundary !== undefined) continue
        participant.recordBoundary = value.records?.length ?? 0
        migrated = true
      }
      reconcile(value.directory, next)
      if (migrated || next.records?.length !== value.records?.length) {
        next.revision = revisionOf(randomUUID())
        await saveBinding(id, next)
      }
    } catch {}
  }
  return owner
}
