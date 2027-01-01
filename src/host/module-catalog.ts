import { existsSync, linkSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join, resolve, sep } from 'node:path'
import { Document } from 'yaml'
import type { YAMLMap } from 'yaml'
import { CUSTOM_MODULE_TEMPLATE_ID, isModuleId, PERSONAL_MODULE_ID, suffixedModuleId } from '../shared/module-ids.ts'
import type { ResourceRef } from '../shared/resource-refs.ts'
import { assertModuleDirectory, assertModuleId, createModuleStage, listModuleDirectoryPaths, moduleDirectoryIdentity, modulePathExists } from './module-install.ts'
import { buildModuleCandidate, finalizeModuleCandidate } from './write-module.ts'
import { installModuleDirectory, leftoverStageWarning, recoverModuleInstallations, type ModuleInstallOutcome } from './module-install-transaction.ts'
import { findModuleDir, isEditableModuleDir, packageModulesDir, userModulesDir } from './module-dirs.ts'
import { readModuleMetadata } from './module-spec.ts'
import { enabledModuleIds } from './config-store.ts'
import type { ModuleDeployment } from './config-store.ts'
import { modelRequestRules } from './prompt-configs.ts'
import { moduleFactsView, resolveModuleFacts, resolveModuleParams } from './module-params.ts'
import { enabledRuleAudiences } from './module-capability-compat.ts'
import { assertModuleDefinitionCurrent, loadValidatedModuleDefinition, restoreModuleRules, serializeModuleDefinition } from './module-slices.ts'
import { parseDefinition, projectSource, readDefinitionText } from './module-snapshot.ts'
import { failureReason, revisionOf, rulesConflict, withModuleLock } from './module-write.ts'
import { MODULE_DEFINITION_FILE, RULES_DIR } from './paths.ts'
import type { ModuleSummary } from '../shared/bridge-contract.ts'

function customModuleDefinition(id: string, name = '自定义模块'): Document<YAMLMap> {
  return new Document<YAMLMap>({
    id, name, version: '1.0.0', engineCompat: '>=0.4.2',
    meta: { source: 'manual' }, capabilities: [{ use: 'plugin.rules' }], order: 9,
  })
}

export function readModuleView(directory: string, deployment: ModuleDeployment) {
  const { spec, declaredKeys, hasRule } = readModuleMetadata(directory, deployment)
  const params = resolveModuleParams(spec)
  const facts = resolveModuleFacts(spec, params, isEditableModuleDir(directory))
  return { spec, declaredKeys, hasRule, params, facts }
}

export function readModuleCatalog(moduleRoot: string, deployment: ModuleDeployment) {
  const enabled = new Set(enabledModuleIds(moduleRoot, deployment.source))
  const modules = listModuleDirectoryPaths(moduleRoot).map((entry): ModuleSummary => {
    const { id } = entry
    const base = { id, user: true, enabled: enabled.has(id) }
    if ('broken' in entry) return { ...base, name: id, renderable: false, broken: entry.broken }
    const directory = entry.dir
    try {
      const { spec, declaredKeys, hasRule, params, facts } = readModuleView(directory, deployment)
      const modelRules = modelRequestRules(params)
      return {
        ...base,
        name: spec.name,
        renderable: facts.effectiveModules !== null,
        ...(typeof spec.description === 'string' && spec.description.length > 0 ? { description: spec.description } : {}),
        ...(spec.meta !== undefined && spec.meta !== null ? { meta: spec.meta } : {}),
        facts: moduleFactsView(facts),
        ...(!enabledRuleAudiences(spec).size ? { ruleEngineDisabled: true } : {}),
        ...(spec.resourceRefs?.length ? { resourceRefCount: spec.resourceRefs.length } : {}),
        ...(modelRules.length === 0 ? {} : { modelRuleOverrides: Object.fromEntries(modelRules.map(rule => [rule.id, hasRule(rule.id)])) }),
        declares: declaredKeys,
      }
    } catch (error) {
      return { ...base, name: id, renderable: false, broken: failureReason(error) }
    }
  }).sort((a, b) => a.id.localeCompare(b.id))
  return modules
}

export function createBuiltinTemplateReader() {
  const names = new Map<string, { revision: string; name: string }>()
  return () => {
    const root = packageModulesDir()
    let entries
    try {
      entries = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory())
    } catch {
      names.clear()
      return []
    }
    const result: Array<{ id: string; name: string }> = []
    const present = new Set(entries.map(entry => entry.name))
    for (const id of names.keys()) if (!present.has(id)) names.delete(id)
    for (const id of present) {
      try {
        const { dir, text } = readDefinitionText(join(root, id))
        const revision = revisionOf(text)
        const previous = names.get(id)
        if (previous?.revision === revision) {
          result.push({ id, name: previous.name })
          continue
        }
        const { source } = projectSource(dir, parseDefinition(text).toJS(), {}, false)
        const name = typeof source.name === 'string' ? source.name : id
        if (previous || names.size < 32) names.set(id, { revision, name })
        result.push({ id, name })
      } catch {
        names.delete(id)
      }
    }
    return result.sort((a, b) => a.id.localeCompare(b.id))
  }
}

function restoreModuleDefinition(root: string, id: string): void {
  withModuleLock(root, id, () => {
    const dir = assertModuleDirectory(root, id)
    const file = join(dir, MODULE_DEFINITION_FILE)
    if (modulePathExists(file)) return
    const identity = moduleDirectoryIdentity(dir)
    const snapshot = loadValidatedModuleDefinition(dir)
    const definition = serializeModuleDefinition(snapshot)
    const stage = createModuleStage(dir, '.module-definition-')
    try {
      const candidate = join(stage, MODULE_DEFINITION_FILE)
      writeFileSync(candidate, definition.text, 'utf8')
      if (moduleDirectoryIdentity(dir) !== identity) throw new Error('补齐期间模块目录已变化')
      assertModuleDefinitionCurrent(snapshot)
      linkSync(candidate, file)
    } finally {
      rmSync(stage, { recursive: true, force: true })
    }
  })
}

export function ensureModuleSeed(root = userModulesDir(), warn?: (message: string) => void): { created: string[] } {
  const created: string[] = []
  try {
    const blocked = recoverModuleInstallations(root, warn)
    mkdirSync(root, { recursive: true })
    for (const entry of listModuleDirectoryPaths(root)) {
      if (blocked.has(entry.id)) continue
      try {
        if ('broken' in entry) throw new Error(entry.broken)
        if (!modulePathExists(join(entry.dir, RULES_DIR))) {
          restoreModuleRules(entry.dir)
          if (!modulePathExists(join(entry.dir, RULES_DIR))) throw new Error('缺少 module.yml 和 rules/')
        }
        if (!modulePathExists(join(entry.dir, MODULE_DEFINITION_FILE))) restoreModuleDefinition(root, entry.id)
      } catch (error) {
        warn?.(`prompt-tool: 模块 ${entry.id} 补齐失败：${String((error as Error).message ?? error)}`)
      }
    }
    for (const entry of readdirSync(packageModulesDir(), { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || blocked.has(entry.name)) continue
      const target = join(root, entry.name)
      if (modulePathExists(target)) continue
      const source = join(packageModulesDir(), entry.name)
      try {
        const result = installModuleDirectory({
          root,
          id: entry.name,
          expectedVersion: null,
          build: (candidate) => buildModuleCandidate(candidate, source, entry.name, undefined, { validate: false }),
        })
        if (result.state === 'installed') {
          created.push(entry.name)
          if (result.leftoverStage !== undefined) warn?.(leftoverStageWarning(result.leftoverStage))
        }
      } catch {
      }
    }
  } catch {
  }
  return { created }
}

function nextModuleDirId(id: string, root: string, autoSuffix: boolean): { ok: true; id: string } | { ok: false; message: string } {
  const free = (candidate: string): boolean => !modulePathExists(join(root, candidate))
  if (free(id)) return { ok: true, id }
  if (!autoSuffix) return { ok: false, message: `用户目录已存在同名预设 ${id}，请先删除再新建` }
  for (let suffix = 2; ; suffix++) {
    const candidate = suffixedModuleId(id, `-${suffix}`)
    if (free(candidate)) return { ok: true, id: candidate }
  }
}

function requireInstalled(result: ModuleInstallOutcome, conflictMessage: string, warn?: (message: string) => void): void {
  if (result.state === 'conflict') throw rulesConflict(conflictMessage)
  if (result.state === 'recovery-required') throw new Error(`模块安装失败且恢复失败；原目录保留在 ${result.backupPath}`)
  if (result.leftoverStage !== undefined) warn?.(leftoverStageWarning(result.leftoverStage))
}

function installDefinition(root: string, targetId: string, doc: Document<YAMLMap>, warn?: (message: string) => void): void {
  const result = installModuleDirectory({
    root,
    id: targetId,
    expectedVersion: null,
    build: (candidate) => finalizeModuleCandidate(candidate, targetId, doc),
  })
  requireInstalled(result, `目标模块已存在：${targetId}`, warn)
}

export function installPersonalRule(rule: unknown, warn?: (message: string) => void): void {
  const doc = customModuleDefinition(PERSONAL_MODULE_ID, '我的规则')
  doc.set('rules', [rule])
  installDefinition(userModulesDir(), PERSONAL_MODULE_ID, doc, warn)
}

export function installComposedModule(name: string, refs: ResourceRef[], warn?: (message: string) => void): string {
  const root = userModulesDir()
  const allocated = nextModuleDirId('collection', root, true)
  if (!allocated.ok) throw rulesConflict(allocated.message)
  const doc = customModuleDefinition(allocated.id, name)
  doc.set('resourceRefs', refs)
  installDefinition(root, allocated.id, doc, warn)
  return allocated.id
}
function copyModuleDirectory(source: string, root: string, targetId: string, warn?: (message: string) => void): void {
  const result = installModuleDirectory({
    root,
    id: targetId,
    expectedVersion: null,
    build: (candidate) => buildModuleCandidate(candidate, source, targetId, undefined, { validate: false }),
  })
  requireInstalled(result, `目标预设已存在：${targetId}`, warn)
}

export function cloneBuiltinModule(id: string, autoSuffix = false, moduleRoot = userModulesDir(), warn?: (message: string) => void): { ok: true; id: string } | { ok: false; message: string } {
  try {
    assertModuleId(id)
    const custom = id === CUSTOM_MODULE_TEMPLATE_ID
    const builtin = custom ? undefined : findModuleDir(packageModulesDir(), id)
    if (!custom && builtin === undefined) {
      return { ok: false, message: `预设 ${id} 不是包内置预设` }
    }
    const allocated = nextModuleDirId(id, moduleRoot, autoSuffix)
    if (!allocated.ok) return allocated
    assertModuleId(allocated.id)
    if (custom) installDefinition(moduleRoot, allocated.id, customModuleDefinition(allocated.id), warn)
    else copyModuleDirectory(builtin!, moduleRoot, allocated.id, warn)
    return { ok: true, id: allocated.id }
  } catch (error) {
    return { ok: false, message: `新建预设失败：${failureReason(error)}` }
  }
}

export function duplicateUserModule(id: string, moduleRoot = userModulesDir(), warn?: (message: string) => void, hasMemory?: (moduleId: string) => boolean): { ok: true; id: string } | { ok: false; message: string } {
  try {
    assertModuleId(id)
    const root = resolve(moduleRoot)
    const source = assertModuleDirectory(root, id)
    let targetId = suffixedModuleId(id, '-copy')
    for (let suffix = 2; modulePathExists(join(root, targetId)) || hasMemory?.(targetId); suffix++) {
      targetId = suffixedModuleId(id, `-copy${suffix}`)
    }
    copyModuleDirectory(source, root, targetId, warn)
    return { ok: true, id: targetId }
  } catch (error) {
    return { ok: false, message: `复制预设失败：${failureReason(error)}` }
  }
}

export async function openModuleLocation(
  id: string,
  moduleRoot = userModulesDir(),
  spawnImpl: typeof spawn = spawn,
): Promise<{ ok: true; path: string } | { ok: false; message: string; path: string }> {
  const isBareId = isModuleId(id)
  if (!isBareId) {
    return { ok: false, message: `非法预设 id：${id}`, path: '' }
  }
  const dir = resolve(join(moduleRoot, id))
  const rootResolved = resolve(moduleRoot)
  if (dir !== rootResolved && !dir.startsWith(rootResolved + sep)) {
    return { ok: false, message: `预设路径越界：${id}`, path: dir }
  }
  if (!existsSync(dir)) {
    return { ok: false, message: `预设 ${id} 不存在`, path: dir }
  }
  try {
    assertModuleDirectory(moduleRoot, id)
    const command = process.platform === 'win32' ? 'explorer'
      : process.platform === 'darwin' ? 'open' : 'xdg-open'
    const child = spawnImpl(command, [dir], { detached: true, stdio: 'ignore' })
    const failure = await new Promise<string | null>((resolveFailure) => {
      child.once('spawn', () => resolveFailure(null))
      child.once('error', (error) => resolveFailure(failureReason(error)))
    })
    if (failure !== null) return { ok: false, message: `打开目录失败：${failure}`, path: dir }
    child.unref()
    return { ok: true, path: dir }
  } catch (error) {
    return { ok: false, message: `打开目录失败：${failureReason(error)}`, path: dir }
  }
}
