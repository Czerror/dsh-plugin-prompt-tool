import { unwatchFile, watchFile } from 'node:fs'
import { enableTablePath, readStorageConfig } from '../../host/config-store.ts'
import { userModulesDir } from '../../host/module-dirs.ts'
import { assertNoModuleLinks } from '../../host/module-install.ts'
import { readLayerSettings } from '../../host/module-layer-settings.ts'
import type { AgentAssemblyOptions } from '../agent-assembly.ts'
import { dependenciesCurrent, dependencyStamp, fileStamp } from './module-snapshots.ts'

export function createSourceWatcher({ moduleRoot, enabledModules }: AgentAssemblyOptions, onChange: (file: string, moduleId?: string) => void) {
  const configFiles = new Set([enableTablePath(moduleRoot), enableTablePath(userModulesDir())])
  let references = new Map<string, { moduleId: string; stamp: string }>()
  const listeners = new Map<string, () => void>()
  let inFlight: ((file: string) => boolean) | undefined
  function replace(files: ReadonlySet<string>) {
    for (const [file, listener] of listeners) {
      if (files.has(file)) continue
      unwatchFile(file, listener)
      listeners.delete(file)
    }
    for (const file of files) {
      if (listeners.has(file)) continue
      const listener = () => {
        if (listeners.get(file) === listener) onChange(file, references.get(file)?.moduleId)
      }
      watchFile(file, { persistent: false, interval: 200 }, listener)
      listeners.set(file, listener)
    }
  }
  function readDeployment() {
    const { source } = readStorageConfig(moduleRoot)
    const params = readLayerSettings(source.layerSettings)
    const deployment = moduleRoot === userModulesDir() ? { source, params } : undefined
    return { source, ids: [...enabledModules(source)], deployment }
  }
  return {
    readDeployment,
    covers(file: string) {
      const source = references.get(file)
      return inFlight?.(file) === true || source !== undefined && source.stamp === fileStamp(file)
    },
    beginBatch() {
      const files = new Map([...configFiles].map(file => [file, fileStamp(file)]))
      const observed = new Map<string, string>()
      const next: typeof references = new Map()
      const watchReference = (file: string, moduleId: string, cached: boolean) => {
        const stamp = files.get(file) ?? (cached ? references.get(file)?.stamp : undefined) ?? fileStamp(file)
        next.set(file, { moduleId, stamp })
      }
      const covers = (file: string) => files.has(file) ? fileStamp(file) === files.get(file)
        : observed.has(file) && dependencyStamp(file) === observed.get(file)
      inFlight = covers
      const { source, ids, deployment } = readDeployment()
      const batchCurrent = () => {
        if (inFlight !== covers) return false
        assertNoModuleLinks(moduleRoot)
        for (const file of configFiles) assertNoModuleLinks(file)
        if (!dependenciesCurrent(files, fileStamp) || !dependenciesCurrent(observed)) return false
        const current = enabledModules(source)
        return current.length === ids.length && current.every((id, index) => id === ids[index])
      }
      const commitSources = () => {
        if (inFlight !== covers) return
        references = next
        replace(new Set([...configFiles, ...observed.keys(), ...references.keys()]))
      }
      return { ids, files, observed, batchCurrent, deployment, watchReference, commitSources }
    },
    endBatch() { inFlight = undefined },
    start() { replace(configFiles) },
    dispose() {
      inFlight = undefined
      references.clear()
      replace(new Set())
    },
  }
}
