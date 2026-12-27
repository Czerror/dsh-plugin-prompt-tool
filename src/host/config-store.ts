import { lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isMap, isSeq, parseDocument } from 'yaml'
import { replaceVersionedText } from './versioned-text.ts'
import { moduleDirExists } from './module-dirs.ts'
import { assertModuleDirectory, assertModuleId, assertNoModuleLinks, modulePathExists } from './module-install.ts'
import { failureReason, ModuleWriteError, deleteYamlPath, revisionOf, rulesConflict, serializeWithoutSharedAlias, withModuleLock } from './module-write.ts'
import { assertUniqueSettings, engineParamPath, readLayerSettings } from './module-layer-settings.ts'
import { isModuleId } from '../shared/module-ids.ts'
import { assertCrossModuleGroups, assertCrossModuleParticipantPaths } from './module-rule-groups.ts'
import { readWorkbenchDefinitions, type ModuleDefinitionSnapshot } from './module-snapshot.ts'

const ENABLE_TABLE_SCHEMA = 3
const STORAGE_CONFIG_FILE = 'config.yml'

export function enableTablePath(moduleRoot: string): string {
  return join(dirname(moduleRoot), STORAGE_CONFIG_FILE)
}

export interface StorageConfigSnapshot {
  doc: ReturnType<typeof parseDocument>
  source: Record<string, unknown>
  text: string | null
  revision: string | null
  mode?: number
}

export function readStorageConfig(moduleRoot: string): StorageConfigSnapshot {
  const file = enableTablePath(moduleRoot)
  assertNoModuleLinks(moduleRoot)
  assertNoModuleLinks(file)
  if (!modulePathExists(file)) {
    const doc = parseDocument(`schemaVersion: ${ENABLE_TABLE_SCHEMA}\nenabled: []\n`)
    return { doc, source: doc.toJS() as Record<string, unknown>, text: null, revision: null }
  }
  const stat = lstatSync(file)
  if (!stat.isFile()) throw new ModuleWriteError('存储配置必须是普通文件', 403, 'storage-config-path')
  if (stat.size > 1024 * 1024) throw new ModuleWriteError('存储配置超过 1 MiB')
  const bytes = readFileSync(file), text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const doc = parseDocument(text, { logLevel: 'silent' })
  if (doc.errors.length > 0 || !isMap(doc.contents)) throw new ModuleWriteError('存储配置 YAML 必须是有效对象')
  const source = doc.toJS() as Record<string, unknown>
  if (Object.hasOwn(source, 'personaSources')) throw new ModuleWriteError('personaSources 已退役；请手工重建人设规则并移除旧来源配置', 400, 'persona-sources-retired')
  return { doc, source, text, revision: revisionOf(bytes), mode: stat.mode }
}

function updateStorageConfig(moduleRoot: string,
  update: (doc: ReturnType<typeof parseDocument>, source: Record<string, unknown>) => Record<string, unknown>,
): StorageConfigSnapshot {
  const file = enableTablePath(moduleRoot), storageRoot = dirname(file)
  readStorageConfig(moduleRoot)
  mkdirSync(storageRoot, { recursive: true })
  return withModuleLock(storageRoot, 'config', () => {
    const current = readStorageConfig(moduleRoot)
    const expected = update(current.doc, current.source)
    const text = serializeWithoutSharedAlias(current.doc, expected, 'YAML 共享引用会改变其他配置；请先解除相关引用')
    if (text === current.text || isDeepStrictEqual(expected, current.source)) return current
    if (Buffer.byteLength(text) > 1024 * 1024) throw new ModuleWriteError('存储配置超过 1 MiB')
    replaceVersionedText({
      file,
      expectedRevision: current.revision,
      read: () => {
        const next = readStorageConfig(moduleRoot)
        return { revision: next.revision, value: next, text: next.text ?? undefined, mode: next.mode }
      },
      prepare: () => text,
      conflict: () => new ModuleWriteError('存储配置已变化，请重新读取', 409, 'storage-config-conflict'),
    })
    return { ...current, source: expected, text, revision: revisionOf(text) }
  })
}

export function enabledModuleIds(moduleRoot: string, source?: StorageConfigSnapshot['source']): string[] {
  return enabledIdsFromSource(source ?? readStorageConfig(moduleRoot).source)
}

function enabledIdsFromSource(source: Record<string, unknown>): string[] {
  if (Number(source.schemaVersion) < ENABLE_TABLE_SCHEMA || source.enabled === undefined) return []
  if (!Array.isArray(source.enabled)) throw new ModuleWriteError('存储配置 enabled 必须是模块 ID 数组')
  const ids = new Set<string>()
  for (const value of source.enabled) {
    const id = typeof value === 'string' ? value.trim() : value
    if (!isModuleId(id)) throw new ModuleWriteError('存储配置 enabled 含有非法模块 ID')
    ids.add(id)
  }
  return [...ids]
}

function resolveEditDir(moduleRoot: string, moduleId: string): string {
  const target = moduleId.trim()
  if (!isModuleId(target)) return ''
  return moduleDirExists(moduleRoot, target) ? join(moduleRoot, target) : ''
}

export function resolveRequestedModuleDir(modulesDir: string, subject: string | undefined): string {
  return subject === undefined ? '' : resolveEditDir(modulesDir, subject)
}

type AppendOrder = (root: string, id: string, snapshots: ReadonlyMap<string, ModuleDefinitionSnapshot>) => void

export async function prepareModuleEnable(moduleRoot: string, id: string, appendOrder: AppendOrder) {
  assertModuleId(id)
  const initial = enabledModuleIds(moduleRoot)
  const ids = [...initial.filter(key => key !== id).sort(), id]
  assertCrossModuleParticipantPaths(moduleRoot, ids)
  const snapshots = await readWorkbenchDefinitions(ids.map(key => assertModuleDirectory(moduleRoot, key)))
  if (!initial.includes(id)) {
    const rules = new Map(snapshots.map((snapshot, index) => [ids[index]!, snapshot.rules]))
    assertCrossModuleGroups(moduleRoot, ids, rules)
  }
  return () => {
    if (!isDeepStrictEqual(initial, enabledModuleIds(moduleRoot))) throw rulesConflict('启用模块已变化，请重新读取后启用')
    appendOrder(moduleRoot, id, new Map(snapshots.map((snapshot, index) => [ids[index]!, snapshot])))
    return writeModuleEnabled(moduleRoot, id, true)
  }
}

export function setModuleEnabled(moduleRoot: string, id: string, enabled: boolean): string[] {
  assertModuleId(id)
  if (typeof enabled !== 'boolean') throw new TypeError('enabled 必须是布尔值')
  if (enabled) {
    const initial = enabledModuleIds(moduleRoot)
    if (!initial.includes(id)) assertCrossModuleGroups(moduleRoot, [...initial, id])
  }
  return writeModuleEnabled(moduleRoot, id, enabled)
}

function writeModuleEnabled(moduleRoot: string, id: string, enabled: boolean): string[] {
  const saved = updateStorageConfig(moduleRoot, (doc, source) => {
    const current = enabledIdsFromSource(source)
    if (enabled && !current.includes(id)) assertCrossModuleGroups(moduleRoot, [...current, id])
    const next = enabled ? current.includes(id) ? current : [...current, id] : current.filter(existing => existing !== id)
    if (isDeepStrictEqual(current, next)) return source
    doc.set('schemaVersion', ENABLE_TABLE_SCHEMA)
    const list = doc.get('enabled', true)
    if (isSeq(list)) list.items = next.map(value => list.items.find(item => String(item) === value) ?? doc.createNode(value))
    else doc.set('enabled', next)
    return { ...source, schemaVersion: ENABLE_TABLE_SCHEMA, enabled: next }
  })
  return enabledIdsFromSource(saved.source)
}

export interface ModuleDeployment {
  source: StorageConfigSnapshot['source']
  params: Record<string, unknown>
  error?: string
}

export function readGlobalLayerSettingsSafe(moduleRoot: string): ModuleDeployment {
  let source: ModuleDeployment['source'] = {}
  try {
    source = readStorageConfig(moduleRoot).source
    return { source, params: readLayerSettings(source.layerSettings) }
  } catch (error) {
    return { source, params: {}, error: failureReason(error) }
  }
}

export function writeGlobalLayerSettings(moduleRoot: string, params: Record<string, unknown>): void {
  assertUniqueSettings(params)
  updateStorageConfig(moduleRoot, (doc, source) => {
    const expected: Record<string, unknown> = { ...source }
    readLayerSettings(source.layerSettings)
    const next = { ...(source.layerSettings === null || typeof source.layerSettings !== 'object' || Array.isArray(source.layerSettings)
      ? {} : source.layerSettings as Record<string, Record<string, unknown>>) }
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null) continue
      const [section, layer, paramKey] = engineParamPath(key, source.layerSettings)
      const empty = value === '' || (Array.isArray(value) && value.length === 0)
      const entries = { ...next[layer] }
      if (empty) {
        deleteYamlPath(doc, [section, layer, paramKey])
        delete entries[paramKey]
        if (Object.keys(entries).length === 0) {
          deleteYamlPath(doc, [section, layer])
          delete next[layer]
        } else next[layer] = entries
      } else {
        doc.setIn([section, layer, paramKey], value)
        next[layer] = { ...entries, [paramKey]: value }
      }
    }
    if (Object.keys(next).length === 0) {
      deleteYamlPath(doc, ['layerSettings'])
      delete expected.layerSettings
    } else expected.layerSettings = next
    return expected
  })
}
