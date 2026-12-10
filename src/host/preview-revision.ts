import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { MODULE_DEFINITION_FILE, RULES_DIR, RULES_SETTINGS_FILE } from './paths.ts'
import { moduleDirectoryIdentity } from './module-install.ts'

export const PREVIEW_PROTOCOL_VERSION = 'st-preview/1'

export interface PreviewFileEntry {
  path: string
  content: string
}

export interface PreviewTargetIdentity {
  kind: 'module-package'
  targetId: string
  targetVersion: string | null
  ownerModule: string
}

export interface PreviewRevisionInput {
  files: PreviewFileEntry[]
  orderCharacterId?: string
  converter: string
  target: PreviewTargetIdentity
}

function fileFingerprint(entry: PreviewFileEntry): [string, string] {
  return [entry.path, createHash('sha256').update(entry.content).digest('hex')]
}

export function computePreviewRevision(input: PreviewRevisionInput): string {
  const canonical = JSON.stringify([
    PREVIEW_PROTOCOL_VERSION,
    input.converter,
    input.files.map(fileFingerprint),
    input.orderCharacterId ?? null,
    [input.target.kind, input.target.targetId, input.target.targetVersion, input.target.ownerModule],
  ])
  return createHash('sha256').update(canonical).digest('hex')
}

export function directoryVersionOf(dir: string, include?: (entry: string) => boolean): string | null {
  const identity = moduleDirectoryIdentity(dir)
  if (identity === undefined) return null
  const installed = lstatSync(join(dir, RULES_DIR, RULES_SETTINGS_FILE), { throwIfNoEntry: false })?.isFile()
  const hash = createHash('sha256').update(identity + '\0')
  const walk = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (installed && prefix === '' && entry.name.toLowerCase() === MODULE_DEFINITION_FILE) continue
      if (prefix === '' && include !== undefined && !include(entry.name)) continue
      if (entry.isSymbolicLink()) throw new Error(`目标包含链接：${entry.name}`)
      const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
      const path = join(current, entry.name)
      if (include !== undefined) {
        const stat = lstatSync(path, { bigint: true })
        hash.update(`${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}\u0000`)
      }
      if (entry.isDirectory()) {
        hash.update(`D\u0000${rel}\u0000`)
        walk(path, rel)
        continue
      }
      if (!entry.isFile()) continue
      hash.update(`F\u0000${rel}\u0000`)
      hash.update(readFileSync(path))
    }
  }
  walk(dir, '')
  if (moduleDirectoryIdentity(dir) !== identity) throw new Error('读取期间模块目录已替换')
  return hash.digest('hex')
}
