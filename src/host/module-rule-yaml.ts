/** 显式生成的作者工作副本，运行仍读取模块提交。 */
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { RuleYamlSnapshot } from '../shared/bridge-contract.ts'
import { loadModuleDefinition, ruleYamlContents } from './module-slices.ts'
import type { ModuleDefinitionSnapshot } from './module-slices.ts'
import { ModuleWriteError, record, revisionOf } from './module-write.ts'
import { RULES_DIR, RULES_SETTINGS_FILE, RULES_VARIABLES_FILE } from './paths.ts'
import { atomicWriteTextFile } from './text-file.ts'

const BASELINES_FILE = '.prompt-tool-rule-yaml-v1.json'
type Baseline = { byteRevision: string; memberRevision: string }
type Baselines = Map<string, Baseline>

interface RuleYamlDraft {
  name: string
  text: string
  byteRevision: string
  changed: boolean
}

export function ruleYamlError(name: string, error: unknown, fallback: 400 | 409 | 500 = 409): ModuleWriteError {
  const reason = error instanceof Error ? error.message : String(error)
  return error instanceof ModuleWriteError ? new ModuleWriteError(`${name}：${reason}`, error.status, error.code)
    : new ModuleWriteError(`${name}：${reason}`, fallback, fallback === 409 ? 'rule-yaml-conflict' : 'rule-yaml-invalid')
}

function memberRevisions(snapshot: ModuleDefinitionSnapshot): Map<string, string> {
  const members = new Map(Object.entries(snapshot.revisions.rules).map(([id, revision]) => [id + '.yml', revision]))
  members.set(RULES_SETTINGS_FILE, snapshot.revisions.settings)
  members.set(RULES_VARIABLES_FILE, snapshot.revisions.variables)
  return members
}

function readWorkingFile(path: string, name: string, existing: ReadonlySet<string>, owned = true): Buffer | 'conflict' | undefined {
  const file = join(path, name)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return undefined
  // 拼写缺席但路径存在，说明当前文件系统将它解析到了另一个文件名。
  if (!owned || !existing.has(name) || !stat.isFile() || stat.nlink !== 1) return 'conflict'
  return readFileSync(file)
}

function readBaselines(path: string, moduleId: string, existing: ReadonlySet<string>): Baselines {
  const bytes = readWorkingFile(path, BASELINES_FILE, existing)
  if (!bytes) return new Map()
  if (bytes !== 'conflict') {
    try {
      const state: unknown = JSON.parse(bytes.toString('utf8'))
      if (record(state) && state.version === 1 && state.moduleId === moduleId && record(state.files)) {
        return new Map(Object.entries(state.files)) as Baselines
      }
    } catch { /* 无法确认归属的基线按冲突处理。 */ }
  }
  throw ruleYamlError(BASELINES_FILE, '无法读取此模块的工作副本基线')
}

function writeWorkingFile(path: string, name: string, text: string): void {
  try { atomicWriteTextFile(join(path, name), text) } catch (error) {
    throw ruleYamlError(name, error, 500)
  }
}

function writeBaselines(path: string, moduleId: string, baselines: Baselines): void {
  writeWorkingFile(path, BASELINES_FILE, JSON.stringify({ version: 1, moduleId, files: Object.fromEntries(baselines) }) + '\n')
}

export function refreshRuleYaml(directory: string): RuleYamlSnapshot {
  const current = loadModuleDefinition(directory)
  const moduleId = basename(current.dir), path = join(current.dir, RULES_DIR)
  const members = memberRevisions(current)
  const contentOf = ruleYamlContents(current)
  const existing = new Set(readdirSync(path))
  const baselines = readBaselines(path, moduleId, existing)
  const files: RuleYamlSnapshot['files'] = []
  let wrote = false
  try {
    for (const [name, memberRevision] of members) {
      const baseline = baselines.get(name)
      const bytes = readWorkingFile(path, name, existing, baseline !== undefined)
      if (bytes === 'conflict') files.push({ name, status: 'conflict' })
      else if (bytes && revisionOf(bytes) !== baseline?.byteRevision) files.push({ name, status: 'modified' })
      else {
        if (!bytes || baseline?.memberRevision !== memberRevision) {
          const text = contentOf(name)
          writeWorkingFile(path, name, text)
          baselines.set(name, { memberRevision, byteRevision: revisionOf(text) })
          wrote = true
        }
        files.push({ name, status: 'clean' })
      }
    }
  } finally {
    if (wrote) writeBaselines(path, moduleId, baselines)
  }
  // 从实际目录名寻找已删除或改名的草稿。基线里的名字不拿来拼路径。
  for (const name of existing) {
    const baseline = baselines.get(name)
    if (!baseline || members.has(name)) continue
    const bytes = readWorkingFile(path, name, existing)
    if (bytes === 'conflict' || (bytes && revisionOf(bytes) !== baseline.byteRevision)) files.push({ name, status: 'conflict' })
  }
  return { files, definitionRevision: current.revision }
}

export function readRuleYamlDrafts(current: ModuleDefinitionSnapshot, names: readonly string[]) {
  const moduleId = basename(current.dir), path = join(current.dir, RULES_DIR)
  const members = memberRevisions(current)
  const existing = new Set(readdirSync(path))
  const baselines = readBaselines(path, moduleId, existing)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const drafts: RuleYamlDraft[] = names.map(name => {
    const baseline = baselines.get(name)
    if (!members.has(name) || !baseline) throw ruleYamlError(name, '文件不是当前模块已生成的可编辑成员')
    const bytes = readWorkingFile(path, name, existing)
    if (!bytes || bytes === 'conflict') throw ruleYamlError(name, '工作副本必须是存在的普通文件')
    const byteRevision = revisionOf(bytes)
    let text: string
    try { text = decoder.decode(bytes) } catch { throw ruleYamlError(name, '文件必须是 UTF-8', 400) }
    return { name, text, byteRevision, changed: byteRevision !== baseline.byteRevision }
  })
  return {
    drafts,
    accept(edited: readonly RuleYamlDraft[], committed: ModuleDefinitionSnapshot): RuleYamlSnapshot {
      if (edited.length) {
        const committedMembers = memberRevisions(committed)
        for (const { name, byteRevision } of edited) baselines.set(name, { byteRevision, memberRevision: committedMembers.get(name)! })
        writeBaselines(path, moduleId, baselines)
      }
      return { files: drafts.map(({ name }) => ({ name, status: 'clean' })), definitionRevision: committed.revision }
    },
  }
}
