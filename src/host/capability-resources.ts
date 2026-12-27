import { lstatSync } from 'node:fs'
import { basename, join } from 'node:path'
import { MODULE_TOOL_NAMES } from '../shared/capabilities/catalog.ts'
import { assertNoModuleLinks } from './module-install.ts'

const ledgerPath = 'data/soul-ledger.jsonl'
export const SOUL_LEDGER_METADATA_PATH = 'data/.soul-ledger.json'
const retiredPaths = ['data/02-soul.jsonl', 'data/02-墨.jsonl', 'data/.soul-ledger-v2.json', 'data/.soul/self.md', 'data/general', 'data/projects']

export function isRetiredMemoryPath(path: string): boolean {
  const key = path.replaceAll('\\', '/').normalize('NFC').toLowerCase()
  return retiredPaths.some(file => key === file || key.startsWith(file + '/'))
}

export function isProtectedDataPath(path: string): boolean {
  return path.toLowerCase() === ledgerPath
}

function assertResourceParent(path: string): void {
  if (isRetiredMemoryPath(path)) throw new Error('旧记忆路径已停用，请离线备份并自行迁移')
  const key = path.toLowerCase()
  if (key.startsWith(ledgerPath + '/') || key.startsWith(SOUL_LEDGER_METADATA_PATH + '/')) throw new Error('账本文件不能作为目录使用')
}

export function assertWritableModulePath(path: string): void {
  assertResourceParent(path)
  const key = path.toLowerCase()
  if (key === SOUL_LEDGER_METADATA_PATH || key === 'data/.soul' || key.startsWith('data/.soul/')) throw new Error('记忆私有数据由宿主管理，不能使用通用文件接口写入')
  if (isProtectedDataPath(path)) throw new Error(`账本只能通过 ${MODULE_TOOL_NAMES.soulLedger} 追加，不能使用通用文件接口`)
}

export function isTimelineSource(path: string): boolean {
  return basename(path) === basename(ledgerPath)
}

export function resolveLedgerPath(dir: string): string {
  assertNoModuleLinks(join(dir, 'data'))
  const stat = lstatSync(join(dir, ledgerPath), { throwIfNoEntry: false })
  if (stat && !stat.isFile()) throw new Error('账本路径包含链接或不是普通文件：' + ledgerPath)
  return ledgerPath
}

export function declaredResourcePath(dir: string, path: string): string {
  assertResourceParent(path)
  return isProtectedDataPath(path) ? resolveLedgerPath(dir) : path
}

export function importResourcePath(_dir: string, path: string): string {
  assertWritableModulePath(path)
  return path
}
