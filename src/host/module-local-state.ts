import { lstatSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { basename, join } from 'node:path'
import { assertPlain, canonicalDirectory, ModuleWriteError, record, revisionOf } from './module-write.ts'
import { RULES_DIR, RULES_SETTINGS_FILE, RULES_VARIABLES_FILE } from './paths.ts'
import { atomicWriteTextFile } from './text-file.ts'
import { assertRuleId } from '../../engine/rule-spec.mjs'

export const MODULE_LOCAL_COMMIT_FILE = '_commit.json'
export const MODULE_LOCAL_INITIALIZED_FILE = '.prompt-tool-local-v1'
const OBJECTS_DIR = '.objects'
const VERSION = 1
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

export interface ModuleLocalReferences {
  moduleId: string
  declaredKeys: string[]
  exportBase: string
  inputs: string
  ruleIds: string[]
  members: Record<string, string>
  hasSourceAliases?: true
  aliasRuleIds?: string[]
  hasProcessRules?: boolean
}

export interface ModuleLocalCommit extends ModuleLocalReferences {
  version: typeof VERSION
  generation: string
  previous?: string
}

/** 已安装具名格式的清单只登记模块输入与导出基底，规则内容由 YAML 成员拥有。 */
export interface NamedModuleManifest {
  version: 3
  moduleId: string
  declaredKeys: string[]
  exportBase: string
  inputs: string
  generation: string
  hasSourceAliases?: true
  aliasRuleIds?: string[]
}
type NamedModuleMetadata = Omit<NamedModuleManifest, 'version' | 'generation'>

function invalid(part: string): ModuleWriteError {
  return new ModuleWriteError(`本地模块提交无效：${part}`)
}

function present(path: string): boolean {
  try { lstatSync(path); return true }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}

function list(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string') && new Set(value).size === value.length
}

function generation(references: ModuleLocalReferences): string {
  const { moduleId, declaredKeys, exportBase, inputs, ruleIds, members, hasSourceAliases, hasProcessRules, aliasRuleIds } = references
  return revisionOf(JSON.stringify({ version: VERSION, moduleId, declaredKeys, exportBase, inputs, ruleIds, members, hasSourceAliases, hasProcessRules, aliasRuleIds }))
}

function assertCommit(directory: string, value: unknown): asserts value is ModuleLocalCommit {
  if (!record(value) || value.version !== VERSION) throw invalid('version')
  if (value.moduleId !== basename(directory)) throw invalid('moduleId')
  if (!list(value.declaredKeys) || !digest(value.exportBase) || !digest(value.inputs)) throw invalid('inputs')
  const members = value.members
  const ruleIds = value.ruleIds
  if (!list(ruleIds) || new Set(ruleIds.map(id => id.toLowerCase())).size !== ruleIds.length
    || !record(members)) throw invalid('members')
  for (const id of ruleIds) assertRuleId(id)
  const files = [RULES_SETTINGS_FILE, RULES_VARIABLES_FILE, ...ruleIds.map(id => `${id}.yml`)]
  if (new Set(files).size !== files.length || Object.keys(members).length !== files.length
    || files.some(file => !Object.hasOwn(members, file) || !digest(members[file]))) throw invalid('members')
  if (value.previous !== undefined && !digest(value.previous)) throw invalid('previous')
  if (value.hasSourceAliases !== undefined && value.hasSourceAliases !== true) throw invalid('hasSourceAliases')
  if (value.aliasRuleIds !== undefined) {
    if (value.hasSourceAliases !== true || !list(value.aliasRuleIds)) throw invalid('aliasRuleIds')
    for (const id of value.aliasRuleIds) assertRuleId(id)
  }
  if (value.hasProcessRules !== undefined && typeof value.hasProcessRules !== 'boolean') throw invalid('hasProcessRules')
  if (value.generation !== generation(value as unknown as ModuleLocalReferences)) throw invalid('generation')
}

function parseCommit(directory: string, text: string): ModuleLocalCommit {
  let value: unknown
  try { value = JSON.parse(text) } catch { throw invalid('JSON') }
  assertCommit(directory, value)
  return value
}

type Pointer = { version: 2; moduleId: string; generation: string } & (
  { base: string; previous?: string; checksum?: string } | { parent: string; id: string; hash: string }
)

function deltaGeneration(moduleId: string, parent: string, id: string, hash: string): string {
  return revisionOf(JSON.stringify([2, moduleId, parent, id, hash]))
}

function baselineChecksum(pointer: { moduleId: string; generation: string; base: string; previous?: string }): string {
  return revisionOf(JSON.stringify([2, pointer.moduleId, pointer.generation, pointer.base, pointer.previous ?? null]))
}

function parsePointer(dir: string, text: string): Pointer | ModuleLocalCommit {
  let value: unknown
  try { value = JSON.parse(text) } catch { throw invalid('JSON') }
  if (record(value) && value.version === 2) {
    if (value.moduleId !== basename(dir) || !digest(value.generation)) throw invalid('pointer')
    if (Object.hasOwn(value, 'base')) {
      if (!digest(value.base) || (value.previous !== undefined && !digest(value.previous))) throw invalid('baseline')
      const expectedKeys = value.checksum === undefined ? 4 : value.previous === undefined ? 5 : 6
      if (Object.keys(value).length !== expectedKeys || (value.checksum === undefined && value.previous !== undefined)
        || (value.checksum !== undefined && value.checksum !== baselineChecksum(value as Pointer & { base: string }))) throw invalid('baseline')
      return value as Pointer
    }
    if (Object.keys(value).length !== 6 || !digest(value.parent) || typeof value.id !== 'string' || !digest(value.hash)) throw invalid('delta')
    assertRuleId(value.id)
    if (deltaGeneration(value.moduleId, value.parent, value.id, value.hash) !== value.generation) throw invalid('delta generation')
    return value as Pointer
  }
  assertCommit(dir, value)
  return value
}

function readPointerText(dir: string): string | undefined {
  const rules = join(dir, RULES_DIR)
  const file = join(rules, MODULE_LOCAL_COMMIT_FILE)
  if (present(rules)) assertPlain(rules, true)
  if (!present(file)) {
    const marker = join(dir, MODULE_LOCAL_INITIALIZED_FILE)
    if (present(marker)) throw invalid('已初始化模块缺少提交记录')
    return undefined
  }
  assertPlain(file)
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(file))
}

function namedManifest(dir: string, text: string): NamedModuleManifest | undefined {
  let value: unknown
  try { value = JSON.parse(text) } catch { throw invalid('JSON') }
  if (!record(value) || value.version !== 3) return undefined
  if (value.moduleId !== basename(dir) || !list(value.declaredKeys) || !digest(value.inputs)
    || !digest(value.exportBase) || !digest(value.generation)) throw invalid('具名模块清单')
  if (value.hasSourceAliases !== undefined && value.hasSourceAliases !== true
    || value.aliasRuleIds !== undefined && (value.hasSourceAliases !== true || !list(value.aliasRuleIds))) throw invalid('aliasRuleIds')
  return value as unknown as NamedModuleManifest
}

export function readNamedModuleManifest(directory: string): NamedModuleManifest | undefined {
  const dir = canonicalDirectory(directory)
  const text = readPointerText(dir)
  return text === undefined ? undefined : namedManifest(dir, text)
}

function namedRulePath(directory: string, name: string): string {
  const rules = join(directory, RULES_DIR)
  assertPlain(rules, true)
  return join(rules, name)
}

export function readNamedRuleFile(directory: string, name: string): string {
  const file = namedRulePath(directory, name)
  assertPlain(file)
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(file))
}

export function namedRuleFileStamp(directory: string, name: string): string {
  const stat = lstatSync(namedRulePath(directory, name), { bigint: true })
  if (!stat.isFile()) throw invalid(name)
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`
}

export function writeNamedRuleFile(directory: string, name: string, text: string): void {
  const file = namedRulePath(directory, name)
  if (present(file)) assertPlain(file)
  atomicWriteTextFile(file, text)
}

export function removeNamedRuleFile(directory: string, name: string): void {
  const file = namedRulePath(directory, name)
  if (!present(file)) return
  assertPlain(file)
  unlinkSync(file)
}

export function publishNamedModuleManifest(directory: string, metadata: NamedModuleMetadata): NamedModuleManifest {
  const { moduleId, declaredKeys, inputs, exportBase, hasSourceAliases, aliasRuleIds } = metadata
  const reference = { version: 3 as const, moduleId, declaredKeys, inputs, exportBase, hasSourceAliases, aliasRuleIds }
  const manifest = { ...reference, generation: revisionOf(JSON.stringify(reference)) }
  writeNamedRuleFile(directory, MODULE_LOCAL_COMMIT_FILE, JSON.stringify(manifest) + '\n')
  markModuleLocalInitialized(directory)
  return manifest
}

/** 旧名文件可能含用户数据；先确认全部目标，最后登记新格式。 */
export function initializeNamedModuleFiles(directory: string, files: Record<string, string>, metadata: NamedModuleMetadata): NamedModuleManifest {
  const missing = Object.entries(files).filter(([name, text]) => {
    if (!present(namedRulePath(directory, name))) return true
    if (readNamedRuleFile(directory, name) !== text) throw new ModuleWriteError(`具名规则文件已存在：${name}`, 409, 'rules-conflict')
    return false
  })
  for (const [name, text] of missing) writeNamedRuleFile(directory, name, text)
  return publishNamedModuleManifest(directory, metadata)
}

/** 旧版 #29 启动迁移按已校验的指针链重组最新状态。 */
export function readModuleLocalCommit(directory: string, previous = false): ModuleLocalCommit | undefined {
  const dir = canonicalDirectory(directory)
  const text = readPointerText(dir)
  if (text === undefined || namedManifest(dir, text)) return undefined
  let head = parsePointer(dir, text)
  if (previous) {
    const hash = head.version === 2 && 'parent' in head ? head.parent : head.previous
    if (hash === undefined) return undefined
    head = parsePointer(dir, readModuleLocalObject(dir, hash))
  }
  const deltas: Array<Pointer & { parent: string; id: string; hash: string }> = []
  let pointer = head
  while (pointer.version === 2 && 'parent' in pointer) {
    deltas.push(pointer)
    pointer = parsePointer(dir, readModuleLocalObject(dir, pointer.parent))
  }
  const base = pointer.version === VERSION ? pointer : parseCommit(dir, readModuleLocalObject(dir, pointer.base))
  if (base.generation !== pointer.generation || (pointer.version === 2 && pointer.checksum !== undefined && pointer.previous !== base.previous)) {
    throw invalid('baseline generation')
  }
  const members = { ...base.members }
  for (const delta of deltas.reverse()) {
    const name = delta.id + '.yml'
    if (!Object.hasOwn(members, name)) throw invalid('delta rule')
    members[name] = delta.hash
  }
  return { ...base, members, generation: head.generation }
}

/** 记录已完成首次提交；放在模块根，整个 rules/ 被意外删除时也能诊断。 */
export function markModuleLocalInitialized(directory: string): void {
  const file = join(canonicalDirectory(directory), MODULE_LOCAL_INITIALIZED_FILE)
  if (present(file)) {
    assertPlain(file)
    if (readFileSync(file, 'utf8') !== `${VERSION}\n`) throw invalid('初始化标记')
  } else atomicWriteTextFile(file, `${VERSION}\n`)
}

function objectPath(directory: string, hash: string): string {
  if (!digest(hash)) throw invalid('object digest')
  const rules = join(canonicalDirectory(directory), RULES_DIR)
  assertPlain(rules, true)
  const objects = join(rules, OBJECTS_DIR)
  assertPlain(objects, true)
  return join(objects, hash)
}

export function readModuleLocalObject(directory: string, hash: string): string {
  const file = objectPath(directory, hash)
  assertPlain(file)
  const bytes = readFileSync(file)
  if (revisionOf(bytes) !== hash) throw invalid(`object ${hash}`)
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
}

export function moduleLocalObjectStamp(directory: string, hash: string): string {
  const stat = lstatSync(objectPath(directory, hash), { bigint: true })
  if (!stat.isFile() || stat.isSymbolicLink()) throw invalid(`object path ${hash}`)
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`
}

/** 写者持有模块锁或拥有私有安装候选。用于清单的非规则输入与导出基底。 */
export function writeModuleLocalObject(directory: string, content: string): string {
  const rules = join(canonicalDirectory(directory), RULES_DIR)
  if (!present(rules)) mkdirSync(rules)
  assertPlain(rules, true)
  const objects = join(rules, OBJECTS_DIR)
  if (!present(objects)) mkdirSync(objects)
  const hash = revisionOf(content)
  const file = objectPath(directory, hash)
  if (present(file)) readModuleLocalObject(directory, hash)
  else atomicWriteTextFile(file, content)
  return hash
}
