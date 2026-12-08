/** 已安装模块的具名 YAML 文件读写。 */
import { lstatSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { assertPlain, ModuleWriteError } from './module-write.ts'
import { RULES_DIR } from './paths.ts'
import { atomicWriteTextFile } from './text-file.ts'

export function namedRulesDirectory(directory: string): string {
  const rules = join(directory, RULES_DIR)
  assertPlain(rules, true)
  return rules
}

export function readNamedRuleBytes(rules: string, name: string): Buffer {
  const file = join(rules, name)
  assertPlain(file)
  return readFileSync(file)
}

export function namedRuleFileStamp(directory: string, name: string): string {
  const stat = lstatSync(join(namedRulesDirectory(directory), name), { bigint: true })
  if (!stat.isFile()) throw new ModuleWriteError(`规则文件不是普通文件：${name}`)
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`
}

export function writeNamedRuleFile(directory: string, name: string, text: string): void {
  const file = join(namedRulesDirectory(directory), name)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat && !stat.isFile()) throw new ModuleWriteError(`规则文件不是普通文件：${name}`)
  atomicWriteTextFile(file, text)
}

export function removeNamedRuleFile(directory: string, name: string): void {
  const file = join(namedRulesDirectory(directory), name)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isFile()) throw new ModuleWriteError(`规则文件不是普通文件：${name}`)
  unlinkSync(file)
}

/** 仅用于尚未发布的安装候选。 */
export function initializeNamedModuleFiles(directory: string, files: Record<string, string>): void {
  mkdirSync(join(directory, RULES_DIR))
  for (const [name, text] of Object.entries(files)) writeNamedRuleFile(directory, name, text)
}
