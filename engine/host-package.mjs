import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

/**
 * @param {string|undefined} entry
 * @param {string|undefined} self
 * @returns {string[]}
 */
export function hostResolutionBases(entry = process.argv[1], self = fileURLToPath(import.meta.url)) {
  const bases = []
  const push = (value) => {
    if (typeof value === 'string' && value.length > 0 && !bases.includes(value)) bases.push(value)
  }
  if (typeof entry === 'string' && entry.length > 0) {
    try { push(realpathSync(entry)) } catch {}
    push(entry)
  }
  push(self)
  return bases
}

/**
 * @param {string} id
 * @param {string|undefined} entry
 * @param {string|undefined} self
 * @returns {string}
 */
export function resolveHostPackage(id, entry, self) {
  const bases = hostResolutionBases(entry, self)
  for (const base of bases) {
    try { return createRequire(base).resolve(id) } catch {}
  }
  throw new Error(`prompt-tool: cannot resolve ${id} from host entry (tried: ${bases.join(', ')})`)
}

export async function importHostPackage(id, entry, self) {
  return import(pathToFileURL(resolveHostPackage(id, entry, self)).href)
}

export const HOST_CAPABILITY_PACKAGES = Object.freeze([
  '@deepseek-ai/dsh-compaction-basic',
  '@deepseek-ai/dsh-ptc-runtime-node',
])

export async function importHostCapability(id) {
  if (!HOST_CAPABILITY_PACKAGES.includes(id)) throw new Error(`host capability not declared: ${id}`)
  return importHostPackage(id)
}
