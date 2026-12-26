import { renameSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { moduleCapability } from '../shared/capabilities/module-configuration.ts'
import { ENGINE_PARAM_DEFINITIONS, ENGINE_PARAM_KEYS } from '../shared/capabilities/setting-definitions.ts'
import { engineParamPath, readModuleLayerSettings } from './module-layer-settings.ts'
import { commitModuleDefinition, loadModuleDefinition } from './module-slices.ts'
import { failureReason, assertUnownedUnchanged, ModuleWriteError, withModuleLock } from './module-write.ts'
import { byLegacy, parseCapabilities, type CapabilityDeclaration } from '../shared/capabilities/catalog.ts'
import type { ModuleDefinitionSnapshot } from './module-slices.ts'
import { assertModuleDirectory, assertModuleTree, createModuleStage } from './module-install.ts'
import { enabledModuleIds } from './config-store.ts'
import { userModulesDir } from './module-dirs.ts'
import { resolveModuleFacts, resolveModuleParams } from './module-params.ts'
import { moduleSpecFromSnapshot } from './module-spec.ts'
import { editableDeclarations, usesSkillFallback } from './module-capability-compat.ts'

function declarations(snapshot: ModuleDefinitionSnapshot) {
  const spec = moduleSpecFromSnapshot(snapshot)
  const params = resolveModuleParams(spec)
  const facts = resolveModuleFacts(spec, params, snapshot.dir)
  return { revision: snapshot.revision, ...editableDeclarations(spec, facts, params) }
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

function editableSnapshot(dir: string, expectedRevision?: string) {
  const snapshot = checkedDefinition(dir, expectedRevision)
  const { source } = snapshot
  if (!Array.isArray(source.modules) && !Array.isArray(source.capabilities)) throw new ModuleWriteError('当前组合没有可编辑的能力清单')
  return snapshot
}

function writeCapabilities(snapshot: ModuleDefinitionSnapshot, next: CapabilityDeclaration[], previous: CapabilityDeclaration[], modules?: string[]) {
  const { source, doc } = snapshot
  if (usesSkillFallback(basename(snapshot.dir), next) && previous.some(row => row.use === 'plugin.skill-search')) {
    const skills = next.filter(row => row.use === 'plugin.skill-search')
    if (!skills.length) next.push({ use: 'plugin.skill-search', mode: 'disable' })
    else if (skills.length === 1 && Object.keys(skills[0]!).length === 1
      && !(Array.isArray(source.capabilities) && source.capabilities.some(row => row.use === 'plugin.skill-search'))) {
      next = next.filter(row => row.use !== 'plugin.skill-search')
    }
  }
  doc.set('capabilities', next)
  if (modules) doc.set('modules', modules)
  assertUnownedUnchanged(source, doc, modules ? ['capabilities', 'modules'] : ['capabilities'], 'YAML 共享引用会改变其他定义，请先解除相关引用')
  return commitModuleDefinition(snapshot, doc)
}

export function replaceModuleCapabilities(dir: string, value: unknown, expectedRevision: string) {
  if (typeof expectedRevision !== 'string' || !Array.isArray(value)) throw new ModuleWriteError('需要能力数组和模块定义版本')
  const snapshot = editableSnapshot(dir, expectedRevision)
  const next = parseCapabilities(value, snapshot.source.modules)
  return declarations(writeCapabilities(snapshot, next, declarations(snapshot).capabilities))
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
      if (enabledModuleIds(moduleRoot).includes(id)) throw new Error(`模块「${id}」已启用，请先停用再删除`)
      const target = assertModuleDirectory(moduleRoot, id)
      assertModuleTree(target)
      stage = createModuleStage(dirname(target), `.${id}.delete-`)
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
    return { ok: false, message: `删除失败：${failureReason(error)}` }
  }
  if (stage === undefined || backupPath === undefined) return { ok: true }
  return discardDeletedStage(stage, backupPath)
}

export function createModuleCapability(moduleDir: string, request: { action: 'create'; capabilityId: string }) {
  const id = request.capabilityId
  const entry = byLegacy.get(id)
  if (!moduleCapability(id) || !entry) throw new Error(`未知引擎能力：${id}`)
  const snapshot = editableSnapshot(moduleDir)
  const { capabilities, modules } = declarations(snapshot)
  const listed = capabilities.some(row => row.use === entry.use)
  if (modules.includes(id) || (listed && snapshot.source.capabilities !== undefined)) {
    return { changed: false, addedModules: [], capabilityIds: [id] }
  }
  writeCapabilities(snapshot, listed ? capabilities : [...capabilities, { use: entry.use }], capabilities)
  return { changed: true, addedModules: [id], capabilityIds: [id] }
}

export function removeModuleCapability(
  moduleDir: string,
  capabilityId: string,
) {
  const snapshot = editableSnapshot(moduleDir)
  const { doc, source } = snapshot
  const capability = moduleCapability(capabilityId)
  const entry = byLegacy.get(capabilityId)
  if (!capability || !entry) throw new Error(`未知引擎能力：${capabilityId}`)
  const modules = Array.isArray(source.modules) ? source.modules : []
  const removedModules = modules.filter(id => id === capabilityId)
  const remainingModules = removedModules.length ? modules.filter(id => id !== capabilityId) : undefined
  // 旧模块保留工具定义和审批配置时，须同时转为显式清单，避免再次推导出工具能力。
  if (capabilityId === 'tool-config-engine' || (source.capabilities !== undefined && !removedModules.length)) {
    const capabilities = source.capabilities === undefined ? declarations(snapshot).capabilities : parseCapabilities(source.capabilities, modules)
    const next = capabilities.filter(row => row.use !== entry.use)
    const changed = remainingModules !== undefined || next.length !== capabilities.length
    if (changed) writeCapabilities(snapshot, next, capabilities, remainingModules)
    return { changed, removedModules, capabilityIds: [capabilityId] }
  }
  const params = readModuleLayerSettings(source)
  const paramKeys = ENGINE_PARAM_KEYS.filter((key) => ENGINE_PARAM_DEFINITIONS[key].card === capabilityId
    && Object.prototype.hasOwnProperty.call(params, key))
  const configs = (source.moduleConfigs ?? {}) as Record<string, unknown>
  const configRows = [...new Set([...capability.rowIds, ...capability.moduleKeys])]
    .filter((rowId) => Object.prototype.hasOwnProperty.call(configs, rowId))
  if (removedModules.length === 0 && paramKeys.length === 0 && configRows.length === 0) {
    return { changed: false, removedModules, capabilityIds: [capabilityId] }
  }
  if (remainingModules) doc.set('modules', remainingModules)
  for (const key of paramKeys) doc.deleteIn(engineParamPath(key, source.layerSettings))
  for (const rowId of configRows) doc.deleteIn(['moduleConfigs', rowId])
  assertUnownedUnchanged(source, doc, ['modules', 'layerSettings', 'moduleConfigs'], 'YAML 共享引用会改变其他定义；请先解除相关引用后再编辑')
  commitModuleDefinition(snapshot, doc)
  return { changed: true, removedModules, capabilityIds: [capabilityId] }
}
