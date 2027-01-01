import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { assertNoModuleLinks, modulePathExists } from './module-install.ts'
import { ensureDataDirectory } from './module-file-path.ts'

export const MEMORY_ROOT = 'data/.memory'
export const LEDGER_PATH = MEMORY_ROOT + '/ledger.jsonl'

export function ensureLedgerDirectory(dir: string) {
  ensureDataDirectory(dir)
  const root = join(dir, MEMORY_ROOT)
  assertNoModuleLinks(root)
  if (!modulePathExists(root)) mkdirSync(root)
}

export function isPrivateModulePath(path: string): boolean {
  const key = path.replaceAll('\\', '/').toLowerCase()
  return key === MEMORY_ROOT || key.startsWith(MEMORY_ROOT + '/')
}

export function assertWritableModulePath(path: string): void {
  if (isPrivateModulePath(path)) throw new Error('记忆私有资料不能通过普通文件接口写入')
}
