import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import type { RuleManifestCheck } from '../engine/rule-runtime.ts'
import { assertModuleDirectory, moduleDirectoryIdentity } from './module-install.ts'
import { runModuleManifest } from './module-manifest.ts'
import { resolveModuleReadPath } from './module-file-path.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    promptToolManifestCheck: RuleManifestCheck
  }
}

const MAX_CHECKS = 32
const CHECK_TTL_MS = 1000

interface ManifestResult {
  dir: string
  identity: string
  stamp: string
  checkedAt: number
  ok: boolean
}

export function createManifestCheckReader(moduleRoot: string): RuleManifestCheck {
  const results = new Map<string, ManifestResult>()
  const read = (moduleId: string): boolean | undefined => {
    const hit = results.get(moduleId)
    try {
      const current = hit && moduleDirectoryIdentity(join(moduleRoot, moduleId))
      const dir = hit && current === hit.identity ? hit.dir : assertModuleDirectory(moduleRoot, moduleId)
      const identity = current ?? moduleDirectoryIdentity(dir)
      if (identity === undefined) {
        results.delete(moduleId)
        return undefined
      }
      const file = resolveModuleReadPath(dir, 'assets/manifest.yml', ['assets'])
      const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false })
      if (!stat?.isFile()) {
        results.delete(moduleId)
        return undefined
      }
      const stamp = `${file}:${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`
      if (hit?.identity === identity && hit.stamp === stamp && performance.now() - hit.checkedAt < CHECK_TTL_MS) return hit.ok
      const { ok } = runModuleManifest(dir, 'check')
      if (!hit && results.size >= MAX_CHECKS) results.delete(results.keys().next().value!)
      results.set(moduleId, { dir, identity, stamp, checkedAt: performance.now(), ok })
      return ok
    } catch {
      results.delete(moduleId)
      return undefined
    }
  }
  return { read }
}
