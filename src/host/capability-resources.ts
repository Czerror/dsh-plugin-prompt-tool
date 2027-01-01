import { lstatSync } from 'node:fs'
import { basename, join } from 'node:path'
import { MODULE_TOOL_NAMES } from '../shared/capabilities/catalog.ts'
import { assertNoModuleLinks } from './module-install.ts'

const ledgerPaths = ['data/ledger.jsonl', 'data/soul-ledger.jsonl'] as const
export const ledgerMetadataPath = (path: string) => path === ledgerPaths[0] ? 'data/.ledger.json' : 'data/.soul-ledger.json'
const metadataPaths = ledgerPaths.map(ledgerMetadataPath)
const retiredPaths = ['data/02-soul.jsonl', 'data/02-墨.jsonl', 'data/.soul-ledger-v2.json', 'data/.soul/self.md', 'data/general', 'data/projects']

export function isRetiredMemoryPath(path: string): boolean {
  const key = path.replaceAll('\\', '/').normalize('NFC').toLowerCase()
  return retiredPaths.some(file => key === file || key.startsWith(file + '/'))
}

export function isProtectedDataPath(path: string): boolean {
  return ledgerPaths.some(file => path.toLowerCase() === file)
}

function assertResourceParent(path: string): void {
  if (isRetiredMemoryPath(path)) throw new Error('旧记忆路径已停用，请离线备份并自行迁移')
  const key = path.toLowerCase()
  if ([...ledgerPaths, ...metadataPaths].some(file => key.startsWith(file + '/'))) throw new Error('账本文件不能作为目录使用')
}

export function isPrivateModulePath(path: string): boolean {
  const key = path.replaceAll('\\', '/').toLowerCase()
  return isProtectedDataPath(key) || isRetiredMemoryPath(key) || metadataPaths.some(file => key === file) || /^data\/\.(?:memory|soul)(?:\/|$)/.test(key)
}

export function assertWritableModulePath(path: string): void {
  assertResourceParent(path)
  if (isProtectedDataPath(path)) throw new Error(`账本只能通过 ${MODULE_TOOL_NAMES.moduleMemory} 追加，不能使用通用文件接口`)
  if (isPrivateModulePath(path)) throw new Error('记忆私有数据由宿主管理，不能使用通用文件接口写入')
}

export function isTimelineSource(path: string): boolean {
  return ledgerPaths.some(file => basename(path) === basename(file))
}

export function resolveLedgerPath(dir: string): string {
  assertNoModuleLinks(join(dir, 'data'))
  const existing = ledgerPaths.filter(file => {
    const stat = lstatSync(join(dir, file), { throwIfNoEntry: false })
    if (stat && !stat.isFile()) throw new Error('账本路径包含链接或不是普通文件：' + file)
    return !!stat
  })
  if (existing.length > 1) throw new Error('模块同时存在新旧账本，请先核对数据')
  return existing[0] ?? ledgerPaths[0]
}

export function declaredResourcePath(dir: string, path: string): string {
  assertResourceParent(path)
  return isProtectedDataPath(path) ? resolveLedgerPath(dir) : path
}
