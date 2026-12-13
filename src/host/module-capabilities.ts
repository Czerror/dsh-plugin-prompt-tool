import { mkdtempSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { engineRecipe, isModuleCapabilityDeclared, moduleCapability } from '../shared/capabilities/module-configuration.ts'
import { ENGINE_PARAM_DEFINITIONS, ENGINE_PARAM_KEYS } from '../shared/capabilities/setting-definitions.ts'
import { engineParamPath, readModuleLayerSettings } from './module-layer-settings.ts'
import { commitModuleDefinition, loadModuleDefinition } from './module-slices.ts'
import { assertUnownedUnchanged, ModuleWriteError, withModuleLock } from './module-write.ts'
import { byLegacy, parseCapabilities, type CapabilityDeclaration } from '../shared/capabilities/catalog.ts'
import type { ModuleDefinitionSnapshot } from './module-slices.ts'
import { assertCompositionArray } from './module-composition.ts'
import { assertModuleDirectory, assertModuleTree } from './module-install.ts'
import { userModulesDir } from './module-dirs.ts'
import { renderComposition, resolveModuleFacts, resolveModuleParams } from './module-params.ts'
import { moduleSpecFromSnapshot, type ModuleSpec } from './module-spec.ts'
import { editableDeclarations } from './module-capability-compat.ts'

function declarations(snapshot: ModuleDefinitionSnapshot) {
  const spec = moduleSpecFromSnapshot(snapshot)
  const params = resolveModuleParams(spec, {})
  const facts = resolveModuleFacts(spec, params, snapshot.dir)
  return { revision: snapshot.revision, ...editableDeclarations(spec, facts, params, snapshot.dir) }
}

function checkedDefinition(dir: string, expectedRevision: string | undefined) {
  const snapshot = loadModuleDefinition(dir)
  if (expectedRevision !== undefined && snapshot.revision !== expectedRevision) {
    throw new ModuleWriteError('模块定义已变化，请重新读取能力声明', 409, 'module-capability-conflict')
  }
  return snapshot
}

export function readModuleCapabilities(dir: string, expectedRevision?: string) {
  return declarations(checkedDefinition(dir, expectedRevision))
}

function writeCapabilities(snapshot: ModuleDefinitionSnapshot, next: CapabilityDeclaration[], previous: CapabilityDeclaration[]) {
  const current = previous.find(row => row.use === 'plugin.skill-search')
  const selected = next.filter(row => row.use === 'plugin.skill-search')
  if (current && selected.length === 0) snapshot.doc.set('implicitSkillSearch', false)
  const saved = snapshot.source.capabilities
  const explicit = Array.isArray(saved) && saved.some(row => row.use === 'plugin.skill-search')
  const unchanged = current && !explicit && isDeepStrictEqual(selected, [current])
  snapshot.doc.set('capabilities', unchanged ? next.filter(row => row.use !== 'plugin.skill-search') : next)
}

export function replaceModuleCapabilities(dir: string, value: unknown, expectedRevision: string) {
  if (typeof expectedRevision !== 'string' || !Array.isArray(value)) throw new ModuleWriteError('需要能力数组和模块定义版本')
  const snapshot = checkedDefinition(dir, expectedRevision)
  const { doc, source } = snapshot
  if (!Array.isArray(source.modules) && !Array.isArray(source.capabilities)) throw new ModuleWriteError('当前组合没有可编辑的能力清单')
  const next = parseCapabilities(value, source.modules)
  writeCapabilities(snapshot, next, declarations(snapshot).capabilities)
  assertUnownedUnchanged(source, doc, ['capabilities', 'implicitSkillSearch'], 'YAML 共享引用会改变其他定义，请先解除相关引用')
  return declarations(commitModuleDefinition(snapshot, doc))
}

// shortcut: 清理失败只返回残留路径，部分删除后的 stage 不能用作完整备份。
function discardDeletedStage(stage: string, backupPath: string): { ok: true; backupPath?: string } {
  try {
    rmSync(stage, { recursive: true, force: true })
    return { ok: true }
  } catch {
    return { ok: true, backupPath }
  }
}

export function removeUserModule(id: string, moduleRoot = userModulesDir()): { ok: true; backupPath?: string } | { ok: false; message: string } {
  let stage: string | undefined
  let backupPath: string | undefined
  try {
    withModuleLock(dirname(moduleRoot), 'config', () => withModuleLock(moduleRoot, id, () => {
      const target = assertModuleDirectory(moduleRoot, id)
      assertModuleTree(target)
      stage = mkdtempSync(join(dirname(target), `.${id}.delete-`))
      const trash = join(stage, id)
      try {
        renameSync(target, trash)
      } catch (error) {
        try { rmSync(stage, { recursive: true, force: true }) } catch {}
        throw error
      }
      backupPath = trash
    }))
  } catch (error) {
    if (stage !== undefined && backupPath !== undefined) return discardDeletedStage(stage, backupPath)
    return { ok: false, message: `删除失败：${error instanceof Error ? error.message : String(error)}` }
  }
  if (stage === undefined || backupPath === undefined) return { ok: true }
  return discardDeletedStage(stage, backupPath)
}

type ModuleCapabilityCreateRequest =
  | { action: 'create'; capabilityId: string }
  | { action: 'create-recipe'; recipeId: string }

interface ModuleCapabilityCreateResult {
  changed: boolean
  addedModules: string[]
  capabilityIds: string[]
}

interface ModuleCapabilityRemoveResult {
  changed: boolean
  removedModules: string[]
  capabilityIds: string[]
}

function sectionKeysOf(capabilityIds: readonly string[]): string[] {
  const keys = new Set<string>()
  for (const id of capabilityIds) {
    const key = moduleCapability(id)?.ownSection?.key
    if (key !== undefined) keys.add(key)
  }
  return [...keys]
}
export function createModuleCapability(
  moduleDir: string,
  request: ModuleCapabilityCreateRequest,
): ModuleCapabilityCreateResult {
  const snapshot = loadModuleDefinition(moduleDir)
  const doc = snapshot.doc
  const source = doc.toJS() as ModuleSpec
  const sourceParams = readModuleLayerSettings(source)
  if (!Array.isArray(source.modules) && !Array.isArray(source.capabilities)) throw new Error('当前组合没有可编辑的能力清单')
  const capabilityIds = request.action === 'create'
    ? [request.capabilityId]
    : (engineRecipe(request.recipeId)?.capabilities ? [...engineRecipe(request.recipeId)!.capabilities] : [])
  if (capabilityIds.length === 0 || capabilityIds.some((id) => moduleCapability(id) === undefined)) {
    throw new Error(`未知引擎能力或 recipe：${request.action === 'create' ? request.capabilityId : request.recipeId}`)
  }
  const currentFacts = resolveModuleFacts(source, resolveModuleParams(source, {}), moduleDir, true)
  const additions = capabilityIds
    .filter((id) => !isModuleCapabilityDeclared(id, currentFacts))
    .flatMap((id) => moduleCapability(id)?.moduleKeys.slice(0, 1) ?? [])
  const { capabilities, modules } = declarations(snapshot)
  const addedModules: string[] = []
  for (const id of additions) {
    const entry = byLegacy.get(id)
    if (!entry || capabilities.some(item => item.use === entry.use)) continue
    capabilities.push({ use: entry.use })
    addedModules.push(id)
  }
  writeCapabilities(snapshot, parseCapabilities(capabilities, modules), capabilities)
  const recipe = request.action === 'create-recipe' ? engineRecipe(request.recipeId) : undefined
  for (const [key, value] of Object.entries(recipe?.initialParams ?? {})) {
    if (!Object.prototype.hasOwnProperty.call(sourceParams, key)) doc.setIn(engineParamPath(key), value)
  }
  let sectionWritten = false
  for (const id of capabilityIds) {
    const section = moduleCapability(id)?.ownSection
    if (section === undefined) continue
    const existing = (source as unknown as Record<string, unknown>)[section.key]
    if (existing !== undefined && existing !== null) continue
    doc.setIn([section.key], JSON.parse(JSON.stringify(section.skeleton)))
    sectionWritten = true
  }
  const candidate = doc.toJS() as ModuleSpec
  const rendered = renderComposition(candidate, {}, moduleDir)
  const rows = assertCompositionArray(rendered, candidate)
  const rowPaths = new Map<string, string>()
  const visit = (value: unknown, path: string): void => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}[${index}]`))
      return
    }
    if (value === null || typeof value !== 'object') return
    const record = value as Record<string, unknown>
    if (typeof record.id === 'string' && record.id.length > 0) {
      const firstPath = rowPaths.get(record.id)
      if (firstPath !== undefined) {
        throw new Error(`预设 ${candidate.id} 的组合包含重复 row id ${JSON.stringify(record.id)}（${firstPath} 与 ${path}）`)
      }
      rowPaths.set(record.id, path)
    }
    for (const [key, child] of Object.entries(record)) visit(child, `${path}.${key}`)
  }
  visit(rows, 'rows')
  for (const id of capabilityIds) {
    const capability = moduleCapability(id)!
    if (!capability.rowIds.some((rowId) => rowPaths.has(rowId))) throw new Error(`能力 ${id} 的组合缺少预期 row`)
  }
  if (addedModules.length === 0 && recipe === undefined && !sectionWritten) return { changed: false, addedModules, capabilityIds }
  if (addedModules.length === 0 && recipe !== undefined && Object.entries(recipe.initialParams ?? {}).every(([key]) => Object.prototype.hasOwnProperty.call(sourceParams, key))) {
    return { changed: false, addedModules, capabilityIds }
  }
  assertUnownedUnchanged(source, doc, ['modules', 'capabilities', 'layerSettings', ...sectionKeysOf(capabilityIds)], 'YAML 共享引用会改变其他定义；请先解除相关引用后再编辑')
  commitModuleDefinition(snapshot, doc)
  return { changed: true, addedModules, capabilityIds }
}

export function removeModuleCapability(
  moduleDir: string,
  capabilityId: string,
): ModuleCapabilityRemoveResult {
  const snapshot = loadModuleDefinition(moduleDir)
  const doc = snapshot.doc
  const source = doc.toJS() as unknown as ModuleSpec & Record<string, unknown>
  const params = readModuleLayerSettings(source)
  if (!Array.isArray(source.modules)) throw new Error('当前预设没有可编辑的 modules 数组；官方组合不支持删除插件能力')
  const capability = moduleCapability(capabilityId)
  if (capability === undefined) throw new Error(`未知引擎能力：${capabilityId}`)
  const modules = source.modules.filter((item): item is string => typeof item === 'string' && item.length > 0)
  const removedModules = modules.filter((module) => capability.moduleKeys.includes(module))
  if (source.capabilities !== undefined && !removedModules.length) {
    throw new Error('该能力未在 modules 中声明，请从能力目录进行修改')
  }
  const section = capability.ownSection
  const sectionPresent = section !== undefined && source[section.key] !== undefined && source[section.key] !== null
  const paramKeys = ENGINE_PARAM_KEYS.filter((key) => ENGINE_PARAM_DEFINITIONS[key].card === capabilityId
    && Object.prototype.hasOwnProperty.call(params, key))
  const configs = (source.moduleConfigs ?? {}) as Record<string, unknown>
  const configRows = [...new Set([...capability.rowIds, ...capability.moduleKeys])]
    .filter((rowId) => Object.prototype.hasOwnProperty.call(configs, rowId))
  if (removedModules.length === 0 && !sectionPresent && paramKeys.length === 0 && configRows.length === 0) {
    return { changed: false, removedModules, capabilityIds: [capabilityId] }
  }
  if (removedModules.length > 0) doc.set('modules', modules.filter((module) => !capability.moduleKeys.includes(module)))
  if (sectionPresent) doc.deleteIn([section!.key])
  for (const key of paramKeys) doc.deleteIn(engineParamPath(key, source.layerSettings))
  for (const rowId of configRows) doc.deleteIn(['moduleConfigs', rowId])
  const candidate = doc.toJS() as ModuleSpec
  assertCompositionArray(renderComposition(candidate, {}, moduleDir), candidate)
  assertUnownedUnchanged(source, doc, ['modules', 'layerSettings', 'moduleConfigs', ...(section === undefined ? [] : [section.key])], 'YAML 共享引用会改变其他定义；请先解除相关引用后再编辑')
  commitModuleDefinition(snapshot, doc)
  return { changed: true, removedModules, capabilityIds: [capabilityId] }
}
