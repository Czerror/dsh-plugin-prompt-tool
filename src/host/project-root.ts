import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { ancestorDirs, instructionPlan } from '../../engine/instruction-files.mjs'

const PROJECT_ROOT_MARKERS = ['.git']

export function hostInstructionPlan(cwd: string): { root: string; dirs: string[] } {
  const dirs = ancestorDirs(cwd)
  const markerDirs = new Set(dirs.filter((dir) => PROJECT_ROOT_MARKERS.some((marker) => existsSync(join(dir, marker)))))
  return instructionPlan(cwd, markerDirs)
}
