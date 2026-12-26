import { lstatSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname, join, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { packageModulesDir } from './module-dirs.ts'
import { assertModuleId, assertModuleDefinitionSource, createModuleStage, moduleDirectoryIdentity, modulePathExists } from './module-install.ts'
import { recoverMissingRules, swapModuleRules } from './module-install-transaction.ts'
import {
  assertUnownedUnchanged, canonicalDirectory, initializeNamedModuleFiles, ModuleWriteError,
  removeNamedRuleFile, revisionOf, rulesConflict, withModuleLock, writeNamedRuleFile,
} from './module-write.ts'
import { MODULE_DEFINITION_FILE, RULES_DIR } from './paths.ts'
import {
  assertModuleDefinitionCurrent, loadModuleDefinition, loadValidatedModuleDefinition, parseDefinition,
  projectSource, readDefinitionText, recordDependency, snapshotInfo, sourceConflict, templateDependencyRevision,
  validateModuleDefinitionDocument, validateRulesBackup, verifyDependencies, type ModuleDefinitionSnapshot,
} from './module-snapshot.ts'
import { mergeModuleDocuments, namedModuleFiles, planNamedUpdates } from './module-yaml.ts'

export {
  assertModuleDefinitionCurrent, loadModuleDefinition, loadValidatedModuleDefinition, validateModuleDefinitionDocument, type ModuleDefinitionSnapshot,
}
export { assertModuleDefinitionFormat, readModuleDeclaredKeys, readModuleVariableMembers, readNamedModuleMeta } from './module-snapshot.ts'
export { assertCanonicalRuleSource, assertVariableValues, normalizeVariableGroup, rulePromptConfigOptions, ruleValueRevision } from './module-projection.ts'

export function restoreModuleRules(directory: string): void {
  if (modulePathExists(join(directory, RULES_DIR))) return
  const dir = canonicalDirectory(directory)
  if (dirname(dir) === canonicalDirectory(packageModulesDir())) return
  const rules = join(dir, RULES_DIR)
  withModuleLock(dirname(dir), basename(dir), () => {
    if (modulePathExists(rules)) return
    if (recoverMissingRules(dir, backup => validateRulesBackup(backup, dir))) return
    if (!modulePathExists(join(dir, MODULE_DEFINITION_FILE))) return
    const identity = moduleDirectoryIdentity(dir)
    const { text } = readDefinitionText(dir)
    const snapshot = validateModuleDefinitionDocument(dir, parseDefinition(text), text)
    const files = moduleFiles(snapshot)
    const stage = createModuleStage(dir, '.rules-recovery-')
    try {
      initializeNamedModuleFiles(stage, files)
      if (moduleDirectoryIdentity(dir) !== identity) throw sourceConflict()
      assertModuleDefinitionCurrent(snapshot)
      if (!modulePathExists(rules)) renameSync(join(stage, RULES_DIR), rules)
    } finally {
      try { rmSync(stage, { recursive: true, force: true }) } catch {}
    }
  })
}

export function materializeModuleDocument(directory: string, doc: ModuleDefinitionSnapshot['doc'], validate?: (snapshot: ModuleDefinitionSnapshot, read: (file: string, encoding: 'utf8') => string) => void, builtinSource?: string): void {
  const dir = canonicalDirectory(directory)
  assertModuleId(basename(dir))
  const snapshot = validateModuleDefinitionDocument(dir, doc, doc.toString())
  initializeNamedModuleFiles(dir, moduleFiles(snapshot, validate, builtinSource))
}

function moduleFiles(snapshot: ModuleDefinitionSnapshot, validate?: (snapshot: ModuleDefinitionSnapshot, read: (file: string, encoding: 'utf8') => string) => void,
  builtinSource?: string): Record<string, string> {
  const { dir } = snapshot
  const info = snapshotInfo(snapshot)
  const { dependencies } = info
  validate?.(snapshot, (file, encoding) => {
    const bytes = readFileSync(file)
    recordDependency(dependencies, file, revisionOf(bytes))
    return bytes.toString(encoding)
  })
  const packageRoot = canonicalDirectory(packageModulesDir())
  const fallback = join(packageRoot, basename(dir))
  if (builtinSource !== fallback && [...dependencies.keys()].some(file => file.startsWith(fallback + sep))) {
    const definition = join(fallback, MODULE_DEFINITION_FILE)
    const revision = templateDependencyRevision(definition)
    assertModuleDefinitionSource(packageRoot, basename(dir))
    recordDependency(dependencies, definition, revision)
  }
  verifyDependencies(info)
  return namedModuleFiles(snapshot, info.projected)
}

export function readModuleDefinitionExport(directory: string): {text: string; revision: string} {
  return serializeModuleDefinition(loadValidatedModuleDefinition(directory))
}

export function serializeModuleDefinition(snapshot: ModuleDefinitionSnapshot): { text: string; revision: string } {
  const { files } = snapshotInfo(snapshot)
  return { text: files ? mergeModuleDocuments(snapshot, files) : snapshot.text, revision: snapshot.revision }
}

export function commitModuleDefinition(snapshot: ModuleDefinitionSnapshot, next: string | ModuleDefinitionSnapshot['doc']): ModuleDefinitionSnapshot {
  const doc = typeof next === 'string' ? parseDefinition(next) : next
  return prepareModuleChanges(snapshot, doc.toJS())()
}

export function prepareModuleChanges(snapshot: ModuleDefinitionSnapshot, input: unknown,
  renamed: ReadonlyMap<string, string> = new Map()): () => ModuleDefinitionSnapshot {
  const { dir } = snapshot
  const { source, info } = projectSource(dir, input)
  const verify = () => {
    assertModuleDefinitionCurrent(snapshot)
    verifyDependencies(info)
  }
  if (isDeepStrictEqual(source, snapshot.source)) return () => {
    verify()
    return snapshot
  }
  const { files } = snapshotInfo(snapshot)
  if (!files) throw new ModuleWriteError('系统模块只读', 403, 'module-readonly')
  const { ids, currentIds, removed, updates } = planNamedUpdates(files, source, info.projected, renamed)
  const fileKey = (id: string) => process.platform === 'win32' ? id.toLowerCase() : id
  const existingIds = new Set(currentIds.map(fileKey))
  const apply = (dir: string) => {
    for (const id of ids) {
      if (!existingIds.has(fileKey(id)) && lstatSync(join(dir, RULES_DIR, id + '.yml'), { throwIfNoEntry: false })) {
        throw rulesConflict(id + '.yml 已存在且不属于当前规则，未覆盖')
      }
    }
    for (const id of removed) removeNamedRuleFile(dir, id + '.yml')
    for (const [name, content] of updates) writeNamedRuleFile(dir, name, content)
  }
  return () => withModuleLock(dirname(dir), basename(dir), () => {
    if (removed.length || updates.size > 1) swapModuleRules(dir, apply, verify)
    else {
      verify()
      apply(dir)
    }
    return loadModuleDefinition(dir, snapshot)
  })
}

export function withModuleDefinition(
  directory: string,
  mutate: (doc: ModuleDefinitionSnapshot['doc'], source: Record<string, unknown>) => void,
  options: { owns: readonly string[] },
): ModuleDefinitionSnapshot {
  const snapshot = loadModuleDefinition(directory)
  mutate(snapshot.doc, snapshot.source)
  assertUnownedUnchanged(snapshot.source, snapshot.doc, options.owns, 'YAML 共享引用会改变其他定义；请先解除相关引用后再编辑')
  return commitModuleDefinition(snapshot, snapshot.doc)
}
