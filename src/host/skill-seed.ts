import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { userSkillsDir } from './paths.ts'

export function packageSkillsDir(): string {
  const candidates = [
    new URL('../skills/', import.meta.url),
    new URL('../../skills/', import.meta.url),
  ]
  for (const candidate of candidates) {
    const dir = fileURLToPath(candidate)
    if (existsSync(dir)) return dir
  }
  throw new Error('prompt-tool: cannot locate package skills/ directory')
}

export function ensureSkillSeed(root = userSkillsDir()): { created: string[] } {
  const created: string[] = []
  try {
    mkdirSync(root, { recursive: true })
    for (const entry of readdirSync(packageSkillsDir(), { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const target = join(root, entry.name)
      if (existsSync(target)) continue
      cpSync(join(packageSkillsDir(), entry.name), target, { recursive: true })
      created.push(entry.name)
    }
  } catch {
  }
  return { created }
}
