import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { userSkillsDir, packageDirectory } from './paths.ts'

export function ensureSkillSeed(root = userSkillsDir()): { created: string[] } {
  const source = packageDirectory('skills')
  const created: string[] = []
  try {
    mkdirSync(root, { recursive: true })
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const target = join(root, entry.name)
      if (existsSync(target)) continue
      cpSync(join(source, entry.name), target, { recursive: true })
      created.push(entry.name)
    }
  } catch {
  }
  return { created }
}
