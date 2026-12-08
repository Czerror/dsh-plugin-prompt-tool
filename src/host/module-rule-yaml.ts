/** 显式操作的作者工作副本。有效模块提交仍由 module-slices 管理。 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { RuleYamlSnapshot } from '../shared/bridge-contract.ts'
import { packageModulesDir } from './module-dirs.ts'
import { moduleDirectoryIdentity } from './module-install.ts'
import { assertRuleFileId, loadModuleDefinition, ruleYamlContents } from './module-slices.ts'
import type { ModuleDefinitionSnapshot } from './module-slices.ts'
import { canonicalDirectory, ModuleWriteError, record, revisionOf, withModuleLock } from './module-write.ts'
import { RULES_DIR, RULES_SETTINGS_FILE, RULES_VARIABLES_FILE } from './paths.ts'
import { atomicWriteTextFile } from './text-file.ts'

const BASELINES_FILE = '.prompt-tool-rule-yaml-v1.json'
const hashPattern = /^[a-f0-9]{64}$/
type Baseline = { byteRevision: string; baseRevision: string }
type Entry = { base?: Baseline; pending?: Baseline }
type Baselines = Map<string, Entry>
type FileObservation = { bytes: Buffer; token: string; byteRevision: string }
type Observed = FileObservation | 'unsafe' | undefined
export interface RuleYamlDraft extends Baseline {
  name: string
  text: string
  fileToken: string
  directoryToken: string
  baselineToken: string
}

export class RuleYamlApplyError extends ModuleWriteError {
  readonly conflicts: string[]

  constructor(files: string[], reason: string, status: 400 | 403 | 409 | 500 = 409) {
    super(`${files.join('、')}：${reason}`, status, status === 409 ? 'rule-yaml-conflict' : 'rule-yaml-invalid')
    this.conflicts = files
  }
}

function conflict(name: string, reason: string) {
  return new RuleYamlApplyError([name], reason)
}

function workingCopy(directory: string) {
  const dir = canonicalDirectory(directory)
  if (dirname(dir) === canonicalDirectory(packageModulesDir())) throw new ModuleWriteError('只读模块不能操作具名规则 YAML', 403)
  const path = join(dir, RULES_DIR)
  const token = (): string => {
    const module = moduleDirectoryIdentity(dir), rules = moduleDirectoryIdentity(path)
    if (!module || !rules) throw conflict(RULES_DIR, '模块或规则目录已变化，请重试')
    return `${module}/${rules}`
  }
  const identity = token()
  return { dir, path, identity, assertCurrent: () => {
    if (token() !== identity) throw conflict(RULES_DIR, '模块或规则目录已变化，请重试')
  } }
}
type WorkingCopy = ReturnType<typeof workingCopy>

function stamp(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}

function observe(copy: WorkingCopy, name: string, managed = true): Observed {
  const file = join(copy.path, name)
  const start = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!start) return undefined
  if (!managed || !start.isFile() || start.nlink !== 1n) return 'unsafe'
  const initial = stamp(start)
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = fstatSync(fd, { bigint: true })
    if (!opened.isFile() || stamp(opened) !== initial) throw conflict(name, '文件读取期间发生变化，请重试')
    const bytes = readFileSync(fd)
    const after = lstatSync(file, { bigint: true, throwIfNoEntry: false })
    if (!after?.isFile() || stamp(after) !== initial) throw conflict(name, '文件读取期间发生变化，请重试')
    const byteRevision = revisionOf(bytes)
    return { bytes, byteRevision, token: `${initial}:${byteRevision}` }
  } finally {
    closeSync(fd)
  }
}

function assertMemberName(name: string): void {
  if (name === RULES_SETTINGS_FILE || name === RULES_VARIABLES_FILE) return
  if (!name.endsWith('.yml')) throw conflict(name, '文件名无效')
  try { assertRuleFileId(name.slice(0, -4)) } catch { throw conflict(name, '文件名无效') }
}

function isBaseline(value: unknown): value is Baseline {
  return record(value)
    && typeof value.byteRevision === 'string' && hashPattern.test(value.byteRevision)
    && typeof value.baseRevision === 'string' && hashPattern.test(value.baseRevision)
}

function readBaselines(copy: WorkingCopy): { file: FileObservation | undefined; entries: Baselines } {
  const file = observe(copy, BASELINES_FILE)
  const entries: Baselines = new Map()
  if (!file) return { file, entries }
  if (file === 'unsafe') throw conflict(BASELINES_FILE, '比较基线必须是普通文件')
  let raw: unknown
  try { raw = JSON.parse(file.bytes.toString('utf8')) } catch {
    throw conflict(BASELINES_FILE, '比较基线无法读取')
  }
  if (!record(raw) || raw.version !== 1 || raw.moduleId !== basename(copy.dir) || !record(raw.files)) {
    throw conflict(BASELINES_FILE, '比较基线与模块身份不一致')
  }
  for (const [name, entry] of Object.entries(raw.files)) {
    assertMemberName(name)
    if (!record(entry) || (entry.base === undefined && entry.pending === undefined)
      || (entry.base !== undefined && !isBaseline(entry.base)) || (entry.pending !== undefined && !isBaseline(entry.pending))) {
      throw conflict(BASELINES_FILE, `文件 ${name} 的比较基线无效`)
    }
    entries.set(name, entry)
  }
  return { file, entries }
}

function assertUnchanged(copy: WorkingCopy, name: string, prior: FileObservation | undefined): void {
  copy.assertCurrent()
  const current = observe(copy, name, prior !== undefined)
  if (current === 'unsafe' || current?.token !== prior?.token) throw conflict(name, '文件在操作期间发生变化，请重试')
}

function writeBaselines(copy: WorkingCopy, entries: Baselines, file: FileObservation | undefined): FileObservation {
  const text = JSON.stringify({ version: 1, moduleId: basename(copy.dir), files: Object.fromEntries(entries) }) + '\n'
  if (file?.bytes.toString('utf8') === text) return file
  atomicWriteTextFile(join(copy.path, BASELINES_FILE), text, {
    beforeReplace: () => assertUnchanged(copy, BASELINES_FILE, file),
  })
  const current = observe(copy, BASELINES_FILE)
  if (!current || current === 'unsafe' || current.byteRevision !== revisionOf(text)) throw conflict(BASELINES_FILE, '比较基线在写入后发生变化')
  return current
}

function baseFor(entry: Entry | undefined, file: Observed): Baseline | undefined {
  if (file && file !== 'unsafe' && entry?.pending?.byteRevision === file.byteRevision) return entry.pending
  return entry?.base
}

function memberRevisions(snapshot: ModuleDefinitionSnapshot): Map<string, string> {
  const members = new Map(Object.entries(snapshot.revisions.rules).map(([id, revision]) => [id + '.yml', revision]))
  members.set(RULES_SETTINGS_FILE, snapshot.revisions.settings)
  members.set(RULES_VARIABLES_FILE, snapshot.revisions.variables)
  return members
}

const portableName = (name: string): string => name.normalize('NFC').toLowerCase()

/** 用实际目录拼写拦下大小写或 Unicode 规范化别名，避免将旧同名文件当成当前工作副本。 */
function fileSpellings(copy: WorkingCopy): Map<string, string | null> {
  const variants = new Map<string, string | null>()
  for (const name of readdirSync(copy.path)) {
    const key = portableName(name)
    variants.set(key, variants.has(key) ? null : name)
  }
  return variants
}

function readWorkingFile(copy: WorkingCopy, name: string, spellings: ReturnType<typeof fileSpellings>, managed = true): Observed {
  const present = spellings.get(portableName(name))
  return present !== undefined && present !== name ? 'unsafe' : observe(copy, name, managed)
}

export function refreshRuleYaml(directory: string): RuleYamlSnapshot {
  const copy = workingCopy(directory)
  return withModuleLock(dirname(copy.dir), basename(copy.dir), () => {
    copy.assertCurrent()
    const current = loadModuleDefinition(copy.dir)
    const contents = ruleYamlContents(current)
    const members = memberRevisions(current)
    const { file, entries } = readBaselines(copy)
    const spellings = fileSpellings(copy)
    const files: RuleYamlSnapshot['files'] = []
    const writes: Array<{ name: string; prior: FileObservation | undefined; text: string; next: Baseline }> = []
    for (const [name, baseRevision] of members) {
      const entry = entries.get(name)
      const observed = readWorkingFile(copy, name, spellings, entry !== undefined)
      const base = baseFor(entry, observed)
      if (observed === 'unsafe' || (observed && !base)) {
        files.push({ name, status: 'conflict' })
      } else if (observed && observed.byteRevision !== base?.byteRevision) {
        files.push({ name, status: 'modified' })
        entries.set(name, { base: base! })
      } else {
        files.push({ name, status: 'clean' })
        if (observed && base?.baseRevision === baseRevision) {
          entries.set(name, { base })
          continue
        }
        const text = contents[name]!
        const next = { byteRevision: revisionOf(text), baseRevision }
        writes.push({ name, prior: observed, text, next })
        entries.set(name, { ...(base ? { base } : {}), pending: next })
      }
    }
    for (const [name, entry] of entries) {
      if (members.has(name)) continue
      // 已移除的工作副本保留在原处，作者仍可取回其中的手改草稿。
      const observed = readWorkingFile(copy, name, spellings)
      if (observed && (observed === 'unsafe' || observed.byteRevision !== baseFor(entry, observed)?.byteRevision)) {
        files.push({ name, status: 'conflict' })
      }
    }
    // 先记前后摘要：刷新中断时，重试按实际文件字节识别已完成的单项。
    const journal = file || entries.size ? writeBaselines(copy, entries, file) : undefined
    let completed = 0
    try {
      for (const { name, prior, text, next } of writes) {
        atomicWriteTextFile(join(copy.path, name), text, { beforeReplace: () => assertUnchanged(copy, name, prior) })
        entries.set(name, { base: next })
        completed++
      }
    } finally {
      if (completed) writeBaselines(copy, entries, journal)
    }
    return { files, definitionRevision: current.revision }
  })
}

/** 应用入口在模块锁内读取所选工作副本；复用调用方已打开的有效提交。 */
export function readRuleYamlDrafts(directory: string, names: readonly string[], current: ModuleDefinitionSnapshot): RuleYamlDraft[] {
  const copy = workingCopy(directory)
  if (current.dir !== copy.dir) throw conflict(RULES_DIR, '模块身份与提交不一致')
  const members = memberRevisions(current)
  const { file: baselines, entries } = readBaselines(copy)
  const spellings = fileSpellings(copy)
  return names.map(name => {
    if (!members.has(name)) throw conflict(name, '文件不是当前模块的可编辑成员')
    const entry = entries.get(name)
    const file = readWorkingFile(copy, name, spellings, entry !== undefined)
    const base = baseFor(entry, file)
    if (!file || file === 'unsafe' || !base || !baselines) throw conflict(name, '缺少已生成的普通文件或比较基线')
    let text: string
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(file.bytes) } catch {
      throw new RuleYamlApplyError([name], '文件必须是 UTF-8', 400)
    }
    return { name, text, byteRevision: file.byteRevision, baseRevision: base.baseRevision,
      fileToken: file.token, directoryToken: copy.identity, baselineToken: baselines.token }
  })
}

/** 在提交点再次核对所选文件，防止使用读取后已被替换的草稿。 */
export function assertRuleYamlDraftsCurrent(directory: string, drafts: readonly RuleYamlDraft[]): void {
  const copy = workingCopy(directory)
  const baselines = observe(copy, BASELINES_FILE)
  for (const draft of drafts) {
    assertMemberName(draft.name)
    const file = observe(copy, draft.name)
    if (copy.identity !== draft.directoryToken || !file || file === 'unsafe' || file.token !== draft.fileToken) {
      throw conflict(draft.name, '文件在应用期间发生变化，请重试')
    }
    if (!baselines || baselines === 'unsafe' || baselines.token !== draft.baselineToken) {
      throw conflict(draft.name, '比较基线在应用期间发生变化，请重试')
    }
  }
  copy.assertCurrent()
}

/** 提交后只推进所选文件的比较基线。随后发生的手改仍与刚提交的字节比较。 */
export function acceptRuleYamlDrafts(directory: string, drafts: readonly RuleYamlDraft[], current: ModuleDefinitionSnapshot,
  adoptedRevisions: ReadonlyMap<string, string>): RuleYamlSnapshot {
  const copy = workingCopy(directory)
  if (current.dir !== copy.dir) throw conflict(RULES_DIR, '模块身份与提交不一致')
  const members = memberRevisions(current)
  const { file, entries } = readBaselines(copy)
  for (const draft of drafts) {
    const baseRevision = adoptedRevisions.get(draft.name)
    if (!baseRevision || !members.has(draft.name) || copy.identity !== draft.directoryToken || file?.token !== draft.baselineToken) {
      throw conflict(draft.name, '模块或比较基线在应用期间发生变化')
    }
    entries.set(draft.name, { base: { byteRevision: draft.byteRevision, baseRevision } })
  }
  writeBaselines(copy, entries, file)
  const files: RuleYamlSnapshot['files'] = drafts.map(draft => {
    const observed = observe(copy, draft.name)
    if (!observed || observed === 'unsafe') return { name: draft.name, status: 'conflict' }
    const clean = observed.byteRevision === draft.byteRevision && adoptedRevisions.get(draft.name) === members.get(draft.name)
    return { name: draft.name, status: clean ? 'clean' : 'modified' }
  })
  return { files, definitionRevision: current.revision }
}
