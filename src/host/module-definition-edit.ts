import { parseDocument } from 'yaml'
import { engineParamPath, readModuleLayerSettings } from './module-layer-settings.ts'
import { assertCanonicalRuleSource, commitModuleDefinition, loadModuleDefinition, withModuleDefinition as commitDefinitionEdit } from './module-slices.ts'
import { deleteYamlPath } from './module-write.ts'
import { assertModuleDirectory } from './module-install.ts'

export function saveModuleParams(
  moduleRoot: string,
  templateName: string,
  params: Record<string, unknown> | undefined,
  promptConfigs: unknown[] | undefined,
): void {
  const snapshot = loadModuleDefinition(assertModuleDirectory(moduleRoot, templateName))
  const doc = snapshot.doc
  readModuleLayerSettings(doc.toJS())
  assertCanonicalRuleSource(doc.toJS())
  if (promptConfigs !== undefined) throw new Error('promptConfigs 写入已退出；请使用 rules 局部事务')
  if (params !== undefined) {
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null || key.trim().length === 0) continue
      const isEmpty = value === '' || (Array.isArray(value) && value.length === 0)
      const path = engineParamPath(key)
      if (isEmpty) deleteYamlPath(doc, path)
      else doc.setIn(path, value)
    }
  }
  commitModuleDefinition(snapshot, doc)
}

export function withModuleDefinition(
  moduleDir: string,
  mutate: (doc: ReturnType<typeof parseDocument>, source: Record<string, unknown>) => void,
  options: { owns: readonly string[] },
): ReturnType<typeof commitDefinitionEdit> {
  return commitDefinitionEdit(moduleDir, (doc, source) => {
    readModuleLayerSettings(doc.toJS())
    mutate(doc, source)
    readModuleLayerSettings(doc.toJS())
  }, options)
}
