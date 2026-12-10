import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { assertModuleDirectory, assertModuleId, assertNoModuleLinks as assertNoLinks, modulePathExists } from './module-install.ts'
import { assertCanonicalRuleSource, exportModuleDefinitionText } from './module-slices.ts'
import type { ModuleSpec } from './module-spec.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function loadModuleSource(root: string, id: string): ModuleSpec | undefined {
  assertModuleId(id)
  const dir = join(root, id)
  assertNoLinks(dir)
  if (!modulePathExists(dir)) return undefined
  const parsed = parseYaml(exportModuleDefinitionText(assertModuleDirectory(root, id)), { logLevel: 'silent' })
  if (!isRecord(parsed)) throw new Error(`模块定义不是对象：${dir}`)
  assertCanonicalRuleSource(parsed)
  return parsed as unknown as ModuleSpec
}

function importPrefixes(id: string): readonly string[] {
  return [`module-${id}-`]
}

function readMergedModules(meta: unknown): Record<string, { active: boolean; capabilities: string[] }> {
  if (!isRecord(meta)) return {}
  if (meta.importedCharacters !== undefined || meta.characterModules !== undefined) throw new Error('旧角色来源登记已退役，请显式转换为原生模块')
  if (isRecord(meta.mergedModules)) return Object.fromEntries(Object.entries(meta.mergedModules).filter(([, value]) =>
    isRecord(value) && typeof value.active === 'boolean' && Array.isArray(value.capabilities)).map(([id, value]) => {
    const row = value as Record<string, unknown>
    return [id, { active: row.active === true, capabilities: (row.capabilities as unknown[]).filter((item): item is string => typeof item === 'string') }]
  }))
  return {}
}

export function assertShareableMemories(spec: ModuleSpec, moduleRoot: string): void {
  if (isRecord(spec.meta) && ['characterMemories', 'importedCharacters', 'characterModules'].some(key => Object.hasOwn(spec.meta!, key))) {
    throw new Error('模块含旧私有记忆或角色来源标记；请重新导入或显式转换并核对记忆归属后再导出')
  }
  const imported = Object.keys(readMergedModules(spec.meta))
  for (const config of spec.rules ?? []) {
    if (!isRecord(config) || typeof config.id !== 'string') continue
    const id = config.id
    const cardId = imported.find(card => importPrefixes(card).some(base => id === `${base}memory` || id.startsWith(`${base}memory-`)))
    if (cardId === undefined) continue
    const original = loadModuleSource(moduleRoot, cardId)
    if (original?.rules?.some(entry => importPrefixes(cardId).some(base => `${base}${entry.id}` === id))) continue
    throw new Error(`无法证明规则 ${id} 的旧记忆来源；请显式转换并核对私有内容后再导出`)
  }
}
