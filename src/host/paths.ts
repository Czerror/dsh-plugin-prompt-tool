import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveDshHome } from '../engine/path-safety.ts'

const packageRoot = dirname(fileURLToPath(import.meta.resolve('dsh-plugin-prompt-tool/package.json')))
export const packageDirectory = (folder: 'modules' | 'skills' | 'templates') => join(packageRoot, folder)

export const dshHome = (): string => resolveDshHome()

export function storageRootOf(home: string): string {
  return join(home, '.prompt-tool')
}

export const storageRoot = (): string => storageRootOf(dshHome())

export const globalVariablesFile = (): string => join(storageRoot(), 'variables.yml')

export const userSkillsDir = (): string => join(dshHome(), 'skills')

export const modulesDir = (): string => join(storageRoot(), 'modules')

export const MODULE_DEFINITION_FILE = 'module.yml'
export const RULES_DIR = 'rules'
export const RULES_SETTINGS_FILE = '_settings.yml'
export const RULES_VARIABLES_FILE = 'variables.yml'
export const isRulesSwapStage = (name: string): boolean => /^\.rules-swap-[A-Za-z0-9]{6}$/.test(name)
