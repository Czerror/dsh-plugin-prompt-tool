import { lstatSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { RulePlan } from '../../engine/rule-spec.ts'
import { resolveModuleDir, userModulesDir } from '../../host/module-dirs.ts'
import { readGlobalLayerSettingsSafe } from '../../host/config-store.ts'
import { assertModuleId } from '../../host/module-install.ts'
import { readRuntimeModuleSpec } from '../../host/module-spec.ts'
import { restoreModuleRules } from '../../host/module-slices.ts'
import { failureReason, ModuleWriteError } from '../../host/module-write.ts'
import { RULES_DIR, RULES_SETTINGS_FILE } from '../../host/paths.ts'
import { ModulePreparationError, prepareDefinition, type PreparedAssembly } from '../capabilities/prepare-module.ts'

export function fileStamp(file: string, read = lstatSync): string {
  const stat = read(file, { bigint: true, throwIfNoEntry: false })
  return stat === undefined ? '' : `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`
}

export function dependencyStamp(file: string): string {
  return fileStamp(file, statSync)
}

export function dependenciesCurrent(files: ReadonlyMap<string, string>, stamp = dependencyStamp): boolean {
  try {
    for (const [file, revision] of files) {
      if (stamp(file) !== revision) return false
    }
    return true
  } catch { return false }
}

type Definition = { dir: string; stamp: string } & ReturnType<typeof readRuntimeModuleSpec>

export function createModuleSnapshots(moduleRoot: string, warnOnce: (message: string) => void) {
  const plans = new Map<string, RulePlan>()
  type DefinitionSource = Definition | { error: unknown; stamp?: string; dependencies?: ReadonlyMap<string, string> }
  const readSources = new Map<string, DefinitionSource>()
  const readDefinitions = (ids: readonly string[], deployment = readGlobalLayerSettingsSafe(userModulesDir()),
    files = new Map<string, string>(), targets?: readonly string[], restoreRules = false) => new Map<string, DefinitionSource>(ids.map(id => {
    let stamp: string | undefined
    try {
      assertModuleId(id)
      const dir = resolveModuleDir(id, moduleRoot)
      const file = join(dir, RULES_DIR, RULES_SETTINGS_FILE)
      stamp = fileStamp(file)
      files.set(file, stamp)
      if (restoreRules && stamp === '') {
        restoreModuleRules(dir)
        stamp = fileStamp(file)
        files.set(file, stamp)
      }
      const previous = readSources.get(id)
      if (targets && !targets.includes(id) && previous?.stamp === stamp
        && (!('error' in previous) || previous.dependencies === undefined || dependenciesCurrent(previous.dependencies))) return [id, previous]
      return [id, { dir, stamp, ...readRuntimeModuleSpec(dir, previous && 'snapshot' in previous ? previous.snapshot : undefined, deployment) }]
    } catch (error) {
      warnOnce(`模块 ${id} 读取失败：${failureReason(error)}`)
      return [id, { error, stamp }]
    }
  }))
  const sourceSignature = (source: DefinitionSource): string =>
    'signature' in source ? source.signature : `error:${failureReason(source.error)}`
  const unchanged = (definitions: ReturnType<typeof readDefinitions>, previous: ReadonlyMap<string, string>): boolean => {
    if (definitions.size !== previous.size) return false
    const ids = previous.keys()
    for (const [id, source] of definitions) {
      if (id !== ids.next().value || sourceSignature(source) !== previous.get(id)) return false
    }
    return true
  }

  function beginBatch(observed: Map<string, string>) {
    const preparedDefinitions = new Map<string, { item: PreparedAssembly; dependencies: Map<string, string>; version: string } | { error: unknown; dependencies: Map<string, string> }>()
    const prepare = async (id: string, source: Definition) => {
      let result = preparedDefinitions.get(id)
      if (result === undefined) {
        const dependencies = new Map<string, string>()
        try {
          const item = await prepareDefinition(moduleRoot, id, source.dir, source.spec, file => {
            if (!dependencies.has(file)) dependencies.set(file, dependencyStamp(file))
            if (!observed.has(file)) observed.set(file, dependencies.get(file)!)
          }, plans.get(id))
          result = { item, dependencies, version: source.signature + JSON.stringify([...dependencies]) }
        } catch (error) {
          result = { error: error instanceof ModulePreparationError ? error
            : new ModuleWriteError(failureReason(error), 400, 'module-broken'), dependencies }
        }
        preparedDefinitions.set(id, result)
      }
      if ('error' in result) throw result.error
      return result
    }
    function accept(definitions: ReadonlyMap<string, DefinitionSource>) {
      readSources.clear()
      for (const id of plans.keys()) if (!definitions.has(id)) plans.delete(id)
      for (const [id, result] of preparedDefinitions) if ('item' in result) plans.set(id, result.item.plan)
      for (const [id, source] of definitions) {
        const prepared = preparedDefinitions.get(id)
        readSources.set(id, prepared && 'error' in prepared ? { ...prepared, stamp: source.stamp } : source)
      }
    }
    return { prepare, accept }
  }

  return {
    readDefinitions, sourceSignature, unchanged, beginBatch,
    clear() { readSources.clear(); plans.clear() },
  }
}
