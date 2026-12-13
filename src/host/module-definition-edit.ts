import { assertUniqueSettings, engineParamPath } from './module-layer-settings.ts'
import { withModuleDefinition } from './module-slices.ts'
import { deleteYamlPath } from './module-write.ts'
import { assertModuleDirectory } from './module-install.ts'

export function saveModuleParams(
  moduleRoot: string,
  templateName: string,
  params: Record<string, unknown>,
): void {
  withModuleDefinition(assertModuleDirectory(moduleRoot, templateName), (doc, source) => {
    assertUniqueSettings(params)
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null || key.trim().length === 0) continue
      const isEmpty = value === '' || (Array.isArray(value) && value.length === 0)
      const path = engineParamPath(key, source.layerSettings)
      if (isEmpty) deleteYamlPath(doc, path)
      else doc.setIn(path, value)
    }
  }, { owns: ['layerSettings'] })
}
