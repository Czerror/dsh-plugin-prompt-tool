import { appendFileSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { ensureDataDirectory, resolveModuleFilePath, resolveModuleReadPath } from './module-file-path.ts'
import { assertWritableModulePath } from './capability-resources.ts'
import { withModuleLock } from './module-write.ts'

const MAX_FILE_BYTES = 1024 * 1024
export const MAX_DATA_FILE_BYTES = 8 * 1024 * 1024

interface ModuleFileContent {
  path: string
  content: string
  bytes: number
}

export function readModuleFile(moduleDir: string, path: string): ModuleFileContent {
  const resolved = resolveModuleReadPath(moduleDir, path, ['assets', 'data'], { allowRootMemory: true })
  const stat = statSync(resolved, { throwIfNoEntry: false })
  if (stat === undefined) return { path, content: '', bytes: 0 }
  if (!stat.isFile()) throw new Error(`模块文件不是普通文件：${path}`)
  const limit = path.startsWith('data/') ? MAX_DATA_FILE_BYTES : MAX_FILE_BYTES
  if (stat.size > limit) throw new Error(`模块文件超过 ${limit === MAX_FILE_BYTES ? '1 MiB' : '8 MiB'}：${path}`)
  const bytes = readFileSync(resolved)
  return { path, content: new TextDecoder('utf-8', { fatal: true }).decode(bytes), bytes: bytes.length }
}

export function appendModuleLine(moduleDir: string, path: string, line: string): void {
  assertWritableModulePath(path)
  if (typeof line !== 'string') throw new TypeError('追加内容必须是字符串')
  const isMemory = path === 'memory.md'
  if (!isMemory && !path.startsWith('data/')) {
    throw new Error(`只能追加到 memory.md 或 data/：${path}`)
  }
  if (Buffer.byteLength(line) > MAX_FILE_BYTES) throw new Error('单次追加超过 1 MiB')
  const content = line.endsWith('\n') ? line : line + '\n'
  withModuleLock(dirname(moduleDir), basename(moduleDir), () => {
    const file = isMemory
      ? resolveModuleFilePath(moduleDir, path, [], { allowRootMemory: true })
      : (ensureDataDirectory(moduleDir), resolveModuleFilePath(moduleDir, path, ['data']))
    const existing = statSync(file, { throwIfNoEntry: false })?.size ?? 0
    const nextBytes = Buffer.byteLength(content)
    if (isMemory && existing + nextBytes > MAX_FILE_BYTES) throw new Error('memory.md 超过 1 MiB')
    if (!isMemory && existing + nextBytes > MAX_DATA_FILE_BYTES) throw new Error(`data 文件超过 8 MiB：${path}`)
    if (line.length === 0) return
    // shortcut: 跨进程更换路径时校验与追加不原子；需要此保证时须校验同一文件句柄。
    appendFileSync(file, content, 'utf8')
  })
}
