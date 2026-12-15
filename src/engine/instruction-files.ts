import { dirname, join } from 'node:path'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import { machinePaths } from './machine-paths.ts'

export const PROJECT_INSTRUCTION_CANDIDATES: readonly string[] = ['AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md']
export const USER_GLOBAL_INSTRUCTION_FILE = 'AGENTS.md'

export const ENGINE_PROJECT_ROOT_MARKERS = ['.git', '.hg', '.svn']

export function ancestorDirs(cwd: string) {
  const dirs = [cwd]
  for (;;) {
    const current = dirs.at(-1)!
    const parent = dirname(current)
    if (parent === current) return dirs
    dirs.push(parent)
  }
}

function resolveProjectRoot(cwd: string, markerDirs: ReadonlySet<string>) {
  for (const dir of ancestorDirs(cwd)) if (markerDirs.has(dir)) return dir
  return cwd
}

function instructionDirs(cwd: string, root: string) {
  const dirs = ancestorDirs(cwd)
  return dirs.slice(0, dirs.indexOf(root) + 1).reverse()
}

export function instructionPlan(cwd: string, markerDirs: ReadonlySet<string>) {
  const root = resolveProjectRoot(cwd, markerDirs)
  return { root, dirs: instructionDirs(cwd, root) }
}

async function presentInDir(fs: FileSystem, dir: string, candidates: readonly string[], signal?: AbortSignal) {
  const found = []
  for (const candidate of candidates) {
    try {
      const target = await fs.resolve(join(dir, candidate), { cwd: dir, signal })
      const info = await fs.stat(target, signal)
      if (info !== undefined && info.type === 'file') found.push(candidate)
    } catch {
    }
  }
  return found
}

export async function collectInstructionFiles(fs: FileSystem, cwd: string, signal?: AbortSignal, home?: string) {
  const markerDirs = new Set<string>()
  for (const dir of ancestorDirs(cwd)) {
    for (const marker of ENGINE_PROJECT_ROOT_MARKERS) {
      try {
        const target = await fs.resolve(join(dir, marker), { cwd: dir, signal })
        if (await fs.stat(target, signal) !== undefined) { markerDirs.add(dir); break }
      } catch {
      }
    }
    if (markerDirs.has(dir)) break
  }
  const plan = instructionPlan(cwd, markerDirs)
  const projectFiles = []
  for (const dir of [...plan.dirs].reverse()) {
    for (const candidate of await presentInDir(fs, dir, PROJECT_INSTRUCTION_CANDIDATES, signal)) {
      projectFiles.push(dir === plan.root ? candidate : join(dir, candidate))
    }
  }
  const userGlobalFiles = []
  const dshHome = home ?? (machinePaths(undefined).DSH_HOME || undefined)
  if (dshHome !== undefined) {
    userGlobalFiles.push(...await presentInDir(fs, dshHome, [USER_GLOBAL_INSTRUCTION_FILE], signal))
  }
  return { root: plan.root, projectFiles, userGlobalFiles, userGlobalHome: dshHome }
}
