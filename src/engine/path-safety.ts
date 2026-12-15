import { homedir } from 'node:os'
import { readlinkSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'

function isWithin(root: string, target: string) {
  if (target === root) return true
  return target.startsWith(root.endsWith(sep) ? root : root + sep)
}

function realPathOf(target: string): string {
  try {
    return realpathSync(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    let link
    try { link = readlinkSync(target) } catch { link = undefined }
    if (link !== undefined) return realPathOf(resolve(dirname(target), link))
    return join(realpathSync(dirname(target)), basename(target))
  }
}

function usableRoots(roots: readonly string[]) {
  const allowed = []
  for (const root of roots) {
    if (typeof root !== 'string' || root.length === 0) continue
    try { allowed.push(realpathSync(root)) } catch {}
  }
  return allowed
}

export function resolveRealWithin(target: string, roots: readonly string[], label = 'path') {
  const real = realPathOf(target)
  const allowed = usableRoots(roots)
  if (allowed.some((root) => isWithin(root, real))) return real
  const shown = allowed.length > 0
    ? allowed.join(', ')
    : roots.filter((root) => typeof root === 'string' && root.length > 0).join(', ') || 'the trust roots'
  throw new Error(`${label} ${JSON.stringify(target)} escapes the trust root: real path ${JSON.stringify(real)} is outside ${shown}`)
}

export function resolveDshHome() {
  const ambient = process.env.DSH_HOME
  if (ambient === undefined || ambient.trim().length === 0) return join(homedir(), '.dsh')
  if (ambient === '~') return homedir()
  return resolve(ambient.startsWith('~/') || ambient.startsWith('~\\') ? join(homedir(), ambient.slice(2)) : ambient)
}
