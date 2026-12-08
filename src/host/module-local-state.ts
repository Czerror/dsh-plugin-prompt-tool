/** 已安装模块的具名 YAML 文件读写。 */
import { lstatSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { assertPlain, ModuleWriteError } from './module-write.ts'
import { RULES_DIR } from './paths.ts'
import { atomicWriteTextFile } from './text-file.ts'

function namedRulePath(directory: string, name: string): string {
  const rules = join(directory, RULES_DIR)
  assertPlain(rules, true)
  return join(rules, name)
}

export function readNamedRuleFile(directory: string, name: string): string {
  const file = namedRulePath(directory, name)
  assertPlain(file)
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(file))
}

export function namedRuleFileStamp(directory: string, name: string): string {
  const stat = lstatSync(namedRulePath(directory, name), { bigint: true })
  if (!stat.isFile()) throw new ModuleWriteError(`规则文件不是普通文件：${name}`)
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`
}

export function writeNamedRuleFile(directory: string, name: string, text: string): void {
  const file = namedRulePath(directory, name)
  if (lstatSync(file, { throwIfNoEntry: false })) assertPlain(file)
  atomicWriteTextFile(file, text)
}

export function removeNamedRuleFile(directory: string, name: string): void {
  const file = namedRulePath(directory, name)
  if (!lstatSync(file, { throwIfNoEntry: false })) return
  assertPlain(file)
  unlinkSync(file)
}

/** 仅用于尚未发布的安装候选。 */
export function initializeNamedModuleFiles(directory: string, files: Record<string, string>): void {
  mkdirSync(join(directory, RULES_DIR))
  for (const [name, text] of Object.entries(files)) writeNamedRuleFile(directory, name, text)
}
