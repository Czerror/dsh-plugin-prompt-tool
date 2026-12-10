import { statSync } from 'node:fs'
import type { RuleManifestCheck } from '../../engine/rule-runtime.mjs'
import { assertModuleDirectory } from './module-install.ts'
import { runModuleManifest } from './module-manifest.ts'
import { resolveModuleReadPath } from './module-file-path.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    promptToolManifestCheck: RuleManifestCheck
  }
}

const stampOf = (path: string): string | undefined => {
  const stat = statSync(path, { throwIfNoEntry: false })
  return stat === undefined ? undefined : `${stat.mtimeMs}:${stat.size}`
}

export function createManifestCheckReader(moduleRoot: string): RuleManifestCheck {
  const dirs = new Map<string, string>()
  const results = new Map<string, { stamp: string; checkedAt: number; ok: boolean | undefined }>()
  const dirOf = (moduleId: string): string | undefined => {
    const hit = dirs.get(moduleId)
    if (hit !== undefined) return hit
    try {
      const dir = assertModuleDirectory(moduleRoot, moduleId)
      dirs.set(moduleId, dir)
      return dir
    } catch { return undefined }
  }
  const read = (moduleId: string): boolean | undefined => {
    const dir = dirOf(moduleId)
    if (dir === undefined) return undefined
    let stamp: string | undefined
    try {
      const file = resolveModuleReadPath(dir, 'assets/manifest.yml', ['assets'])
      const version = stampOf(file)
      stamp = version === undefined ? undefined : `${file}:${version}`
    } catch { results.delete(dir); return undefined }
    if (stamp === undefined) { results.delete(dir); return undefined }
    const hit = results.get(dir)
    if (hit !== undefined && hit.stamp === stamp && performance.now() - hit.checkedAt < 1000) return hit.ok
    let ok: boolean | undefined
    try {
      ok = runModuleManifest(dir, 'check').ok
    } catch { ok = undefined }
    results.set(dir, { stamp, checkedAt: performance.now(), ok })
    return ok
  }
  return { read }
}
