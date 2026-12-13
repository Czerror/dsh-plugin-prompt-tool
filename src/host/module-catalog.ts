import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join, resolve, sep } from 'node:path'
import { Document } from 'yaml'
import type { YAMLMap } from 'yaml'
import { isModuleId } from '../shared/module-ids.ts'
import { assertModuleDirectory, assertModuleId, listModuleDirectoryPaths, moduleDirectoryIdentity, modulePathExists } from './module-install.ts'
import { buildModuleCandidate, finalizeModuleCandidate } from './write-module.ts'
import { installModuleDirectory, leftoverStageWarning, recoverModuleInstallations, type ModuleInstallOutcome } from './module-install-transaction.ts'
import { findModuleDir, isEditableModuleDir, packageModulesDir, userModulesDir } from './module-dirs.ts'
import { readModuleMetadata } from './module-spec.ts'
import { enabledModuleIds } from './config-store.ts'
import type { ModuleDeployment } from './config-store.ts'
import { modelRequestRules } from './prompt-configs.ts'
import { moduleFactsView, resolveModuleFacts, resolveModuleParams } from './module-params.ts'
import { loadModuleDefinition, readModuleDefinitionExport, restoreModuleRules } from './module-slices.ts'
import { withModuleLock } from './module-write.ts'
import { MODULE_DEFINITION_FILE, RULES_DIR } from './paths.ts'
import type { ModuleSummary } from '../shared/bridge-contract.ts'

const BLANK_MODULE_TEMPLATE: Record<string, unknown> = {
  id: 'blank',
  name: '默认模块',
  version: '1.0.0',
  engineCompat: '>=0.4.2',
  description: '空白起点：不预置任何配置，创建入口选完模板后可写入第一节。',
  meta: { source: 'manual' },
  modules: ['rule-engine'],
  order: 9,
}

function blankModuleDefinition(targetId: string): Document<YAMLMap> {
  const doc = new Document<YAMLMap>(structuredClone(BLANK_MODULE_TEMPLATE))
  doc.set('id', targetId)
  doc.commentBefore = [
    '空白模块模板：什么都不声明。',
    '用途：创建入口选完注入模板后「新建空白模块」这一步的源。由引擎按内置模板常量组装（不随包',
    '分发 `modules/blank/`），只声明身份与组合行，没有 rules / params / layerSettings / persona /',
    'variables 等节——客户端把内容写进来时，写路径按既有语义为它建立第一节声明（写成功即声明）。',
    '不预置任何配置卡：新建出来的模块是干净起点，唯一入口是页级「添加」。',
  ].join('\n').replace(/^/gm, ' ')
  return doc
}

export function listModules(moduleRoot: string, deployment: ModuleDeployment): ModuleSummary[] {
  const enabled = new Set(enabledModuleIds(moduleRoot, deployment.source))
  try {
    return listModuleDirectoryPaths(moduleRoot).flatMap((entry): ModuleSummary[] => {
      const { id } = entry
      const active = enabled.has(id)
      if ('broken' in entry) return [{ id, name: id, user: true, renderable: false, broken: entry.broken, enabled: active }]
      const directory = entry.dir
      try {
        const { spec, declaredKeys, hasRule } = readModuleMetadata(directory, deployment)
        if (typeof spec.id !== 'string' || spec.id.length === 0) return []
        const params = resolveModuleParams(spec, {})
        const modelRules = modelRequestRules(params)
        let facts: ModuleSummary['facts']
        try { facts = moduleFactsView(resolveModuleFacts(spec, params, directory, isEditableModuleDir(directory))) } catch {}
        return [{
          id,
          name: spec.name,
          user: true,
          renderable: Array.isArray(spec.modules) || Array.isArray(spec.capabilities) || (typeof spec.composition === 'string' && spec.composition.length > 0),
          ...(typeof spec.description === 'string' && spec.description.length > 0 ? { description: spec.description } : {}),
          ...(spec.meta !== undefined && spec.meta !== null ? { meta: spec.meta } : {}),
          enabled: active,
          ...(facts === undefined ? {} : { facts }),
          ...(modelRules.length === 0 ? {} : { modelRuleOverrides: Object.fromEntries(modelRules.map(rule => [rule.id, hasRule(rule.id)])) }),
          declares: declaredKeys,
        }]
      } catch (error) {
        return [{ id, name: id, user: true, renderable: false, broken: String((error as Error).message ?? error), enabled: active }]
      }
    }).sort((a, b) => a.id.localeCompare(b.id))
  } catch {
    return []
  }
}

export function listBuiltinTemplates(): Array<{ id: string; name: string }> {
  try {
    return readdirSync(packageModulesDir(), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => {
        const dir = join(packageModulesDir(), entry.name)
        try {
          const { source } = loadModuleDefinition(dir)
          return [{ id: entry.name, name: source.name as string }]
        } catch {
          return []
        }
      })
      .sort((a, b) => a.id.localeCompare(b.id))
  } catch {
    return []
  }
}
function restoreModuleDefinition(root: string, id: string): void {
  withModuleLock(root, id, () => {
    const dir = assertModuleDirectory(root, id)
    const file = join(dir, MODULE_DEFINITION_FILE)
    if (modulePathExists(file)) return
    const identity = moduleDirectoryIdentity(dir)
    const definition = readModuleDefinitionExport(dir)
    const stage = mkdtempSync(join(dir, '.module-definition-'))
    try {
      const candidate = join(stage, MODULE_DEFINITION_FILE)
      writeFileSync(candidate, definition.text, 'utf8')
      if (moduleDirectoryIdentity(dir) !== identity || readModuleDefinitionExport(dir).revision !== definition.revision) {
        throw new Error('补齐期间模块目录或规则已变化')
      }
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
        const hasDefinition = modulePathExists(join(entry.dir, MODULE_DEFINITION_FILE))
        if (!modulePathExists(join(entry.dir, RULES_DIR))) {
          if (!hasDefinition) throw new Error('缺少 module.yml 和 rules/')
          restoreModuleRules(entry.dir)
        } else if (!hasDefinition) restoreModuleDefinition(root, entry.id)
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
    const candidate = `${id}-${suffix}`
    if (free(candidate)) return { ok: true, id: candidate }
  }
}

function requireInstalled(result: ModuleInstallOutcome, conflictMessage: string, warn?: (message: string) => void): void {
  if (result.state === 'conflict') throw new Error(conflictMessage)
  if (result.state === 'recovery-required') throw new Error(`模块安装失败且恢复失败；原目录保留在 ${result.backupPath}`)
  if (result.leftoverStage !== undefined) warn?.(leftoverStageWarning(result.leftoverStage))
}

function writeBlankModule(root: string, targetId: string, warn?: (message: string) => void): void {
  const result = installModuleDirectory({
    root,
    id: targetId,
    expectedVersion: null,
    build: (candidate) => finalizeModuleCandidate(candidate, targetId, blankModuleDefinition(targetId), undefined, { validate: false }),
  })
  requireInstalled(result, `目标模块已存在：${targetId}`, warn)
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
    const blank = id === BLANK_MODULE_TEMPLATE.id
    const builtin = blank ? undefined : findModuleDir(packageModulesDir(), id)
    if (!blank && builtin === undefined) {
      return { ok: false, message: `预设 ${id} 不是包内置预设` }
    }
    const allocated = nextModuleDirId(id, moduleRoot, autoSuffix)
    if (!allocated.ok) return allocated
    assertModuleId(allocated.id)
    if (blank) writeBlankModule(moduleRoot, allocated.id, warn)
    else copyModuleDirectory(builtin!, moduleRoot, allocated.id, warn)
    return { ok: true, id: allocated.id }
  } catch (error) {
    return { ok: false, message: `新建预设失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

export function duplicateUserModule(id: string, moduleRoot = userModulesDir(), warn?: (message: string) => void): { ok: true; id: string } | { ok: false; message: string } {
  try {
    assertModuleId(id)
    const root = resolve(moduleRoot)
    const source = assertModuleDirectory(root, id)
    let targetId = `${id}-copy`
    let target = join(root, targetId)
    for (let suffix = 2; modulePathExists(target); suffix++) {
      targetId = `${id}-copy${suffix}`
      target = join(root, targetId)
    }
    copyModuleDirectory(source, root, targetId, warn)
    return { ok: true, id: targetId }
  } catch (error) {
    return { ok: false, message: `复制预设失败：${error instanceof Error ? error.message : String(error)}` }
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
      child.once('error', (error) => resolveFailure(error instanceof Error ? error.message : String(error)))
    })
    if (failure !== null) return { ok: false, message: `打开目录失败：${failure}`, path: dir }
    child.unref()
    return { ok: true, path: dir }
  } catch (error) {
    return { ok: false, message: `打开目录失败：${error instanceof Error ? error.message : String(error)}`, path: dir }
  }
}
