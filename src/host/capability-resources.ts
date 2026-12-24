import { lstatSync } from 'node:fs'
import { basename, join } from 'node:path'
import { MODULE_TOOL_NAMES } from '../shared/capabilities/catalog.ts'
import { assertNoModuleLinks } from './module-install.ts'

const ledgerPath = 'data/02-soul.jsonl'
export const SOUL_LEDGER_METADATA_PATH = 'data/.soul-ledger-v2.json'
const paths = [ledgerPath, 'data/02-墨.jsonl']
const timelineFiles = new Set(paths.map(path => basename(path)))

export function isProtectedDataPath(path: string): boolean {
  return paths.includes(path.normalize('NFC').toLowerCase())
}

function assertResourceParent(path: string): void {
  const key = path.normalize('NFC').toLowerCase()
  if (paths.some(file => key.startsWith(file + '/'))) throw new Error('账本文件不能作为目录使用')
}

export function assertWritableModulePath(path: string): void {
  assertResourceParent(path)
  if (path.toLowerCase() === SOUL_LEDGER_METADATA_PATH) throw new Error('账本历史分界由宿主管理，不能使用通用文件接口追加')
  if (isProtectedDataPath(path)) throw new Error(`账本只能通过 ${MODULE_TOOL_NAMES.soulLedger} 追加，不能使用通用文件接口`)
}

export function isTimelineSource(path: string): boolean {
  return timelineFiles.has(basename(path))
}

export function resolveLedgerPath(dir: string): string {
  assertNoModuleLinks(join(dir, 'data'))
  const existing = paths.filter(path => {
    const stat = lstatSync(join(dir, path), { throwIfNoEntry: false })
    if (stat && !stat.isFile()) throw new Error('账本路径包含链接或不是普通文件：' + path)
    return stat !== undefined
  })
  if (existing.length > 1) throw new Error('新旧账本同时存在，请先核对并迁移')
  return existing[0] ?? ledgerPath
}

export function declaredResourcePath(dir: string, path: string): string {
  assertResourceParent(path)
  return isProtectedDataPath(path) ? resolveLedgerPath(dir) : path
}

export function importResourcePath(dir: string, path: string): string {
  assertResourceParent(path)
  if (!isProtectedDataPath(path)) return path
  const current = resolveLedgerPath(dir)
  if (current !== ledgerPath) throw new Error(`目标已有旧账本 ${current}，请先显式核对并迁移，拒绝创建第二账本`)
  return ledgerPath
}
