import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { dshHome, storageRoot } from './paths.ts'
import { ModuleWriteError, withModuleLock } from './module-write.ts'
import { atomicWriteTextFile } from './text-file.ts'
import { replaceVersionedText } from './versioned-text.ts'
import { createTargetQueue } from '../shared/target-queue.ts'
import type { PromptConfigSpec } from './prompt-configs.ts'
import {
  MAX_INSTRUCTION_FILE_BYTES,
  type InstructionFileSnapshot,
  type InstructionFileStatus,
} from '../shared/instructions.ts'
import { PROJECT_INSTRUCTION_CANDIDATES, USER_GLOBAL_INSTRUCTION_FILE } from '../../engine/instruction-files.mjs'
import { hostInstructionPlan } from './project-root.ts'
const CASE_INSENSITIVE_PLATFORM = process.platform === 'win32' || process.platform === 'darwin'

export interface AgentsFileIdentity {
  fileId: string
  path: string
  displayPath: string
  scope: 'global' | 'project'
}

export interface AgentsFileCard extends AgentsFileIdentity {
  realPath: string
}

export function agentsFileId(path: string): string {
  const normalized = resolve(path)
  const key = CASE_INSENSITIVE_PLATFORM ? normalized.toLowerCase() : normalized
  return createHash('sha256').update(key).digest('hex').slice(0, 16)
}

function realPathOf(path: string, allowMissing = false): string | undefined {
  try {
    return realpathSync.native(path)
  } catch (error) {
    if (!allowMissing || (error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined
    try {
      if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) return undefined
      const parent = dirname(path)
      if (parent === path) return undefined
      const realParent = realPathOf(parent, true)
      return realParent === undefined ? undefined : join(realParent, basename(path))
    } catch {
      return undefined
    }
  }
}

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')

function within(rootDir: string, target: string): boolean {
  const root = CASE_INSENSITIVE_PLATFORM ? resolve(rootDir).toLowerCase() : resolve(rootDir)
  const candidate = CASE_INSENSITIVE_PLATFORM ? resolve(target).toLowerCase() : resolve(target)
  if (candidate === root) return true
  return candidate.startsWith(root.endsWith(sep) ? root : root + sep)
}

export function instructionFileIdFromDisplayPath(displayPath: string, projectRoot?: string, home: string = dshHome()): string | undefined {
  const global = displayPath === '~/.dsh/' + USER_GLOBAL_INSTRUCTION_FILE || displayPath === '$DSH_HOME/' + USER_GLOBAL_INSTRUCTION_FILE
  if (!global && (projectRoot === undefined || isAbsolute(displayPath) || displayPath.includes('\0'))) return undefined
  const root = global ? resolve(home) : resolve(projectRoot!)
  const path = global ? join(root, USER_GLOBAL_INSTRUCTION_FILE) : resolve(root, displayPath)
  if (!within(root, path)) return undefined
  const realPath = realPathOf(path, true)
  const realRoot = realPathOf(root, true)
  if (realPath === undefined || realRoot === undefined || !within(realRoot, realPath)) return undefined
  return agentsFileId(realPath)
}

function displayPathOf(path: string, home: string, projectRoot: string): string {
  const inHome = relative(home, resolve(path))
  if (inHome.length > 0 && !inHome.startsWith('..')) return `~/.dsh/${inHome.replaceAll('\\', '/')}`
  const inProject = relative(projectRoot, resolve(path))
  if (inProject.length > 0 && !inProject.startsWith('..')) return inProject.replaceAll('\\', '/')
  return resolve(path)
}

export function detectAgentsFiles(options: { cwd?: string; home?: string; projects?: boolean } = {}): AgentsFileCard[] {
  const home = resolve(options.home ?? dshHome())
  const cwd = resolve(options.cwd ?? process.cwd())
  const plan = hostInstructionPlan(cwd)
  const root = plan.root
  const realHome = realPathOf(home)
  const realRoot = realPathOf(root)
  const found: AgentsFileCard[] = []
  const seen = new Set<string>()
  const push = (path: string, scope: 'global' | 'project'): void => {
    if (!existsSync(path)) return
    const realPath = realPathOf(path)
    if (realPath === undefined) return
    try {
      if (!statSync(realPath).isFile()) return
    } catch {
      return
    }
    const allowedRoot = scope === 'global' ? realHome : realRoot
    if (allowedRoot === undefined || !within(allowedRoot, realPath)) return
    const identity = CASE_INSENSITIVE_PLATFORM ? realPath.toLowerCase() : realPath
    if (seen.has(identity)) return
    seen.add(identity)
    found.push({
      fileId: agentsFileId(realPath),
      path: resolve(path),
      realPath,
      displayPath: displayPathOf(path, home, root),
      scope,
    })
  }
  push(join(home, USER_GLOBAL_INSTRUCTION_FILE), 'global')
  if (options.projects === false) return found
  for (const dir of plan.dirs) {
    for (const candidate of PROJECT_INSTRUCTION_CANDIDATES) push(join(dir, candidate), 'project')
  }
  return found
}

export function agentsFileCardSpecs(files: readonly AgentsFileIdentity[] = detectAgentsFiles()): PromptConfigSpec[] {
  return files.map((file, index) => ({
    id: `agents-file-${file.fileId}`,
    name: `AGENTS：${file.displayPath}`,
    enabled: true,
    strategy: 'placeholder',
    layer: 'pre-step',
    configKind: 'ordered' as const,
    order: 30 + index,
    role: 'user' as const,
    position: 'after-user' as const,
    dedupe: 'session' as const,
    promotion: 'include-subagents' as const,
    sourceKind: 'instruction-file',
    form: 'instructions',
    fill: 'instruction-hint',
    params: { scope: file.scope, file: file.path, displayPath: file.displayPath, fileId: file.fileId },
  }))
}

export function readAgentsFileSnapshot(file: AgentsFileCard): InstructionFileSnapshot {
  const base = {
    fileId: file.fileId,
    path: file.path,
    displayPath: file.displayPath,
    scope: file.scope,
  }
  const fail = (status: InstructionFileStatus, message: string): InstructionFileSnapshot =>
    ({ ...base, status, text: '', revision: null, message })
  let size: number
  try {
    const stat = statSync(file.realPath)
    if (!stat.isFile()) return fail('unreadable', '不是普通文件')
    size = stat.size
  } catch {
    return fail('missing', '文件不存在或不可访问')
  }
  if (size > MAX_INSTRUCTION_FILE_BYTES) {
    return fail('too-large', `文件超过 ${MAX_INSTRUCTION_FILE_BYTES} 字节上限（${size} 字节），未读取`)
  }
  let bytes: Buffer
  try {
    bytes = readFileSync(file.realPath)
  } catch {
    return fail('unreadable', '文件不可读（权限或 IO 错误）')
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return fail('unreadable', '不是可正确解码的 UTF-8 文件，未读取')
  }
  return { ...base, status: 'ready', text, revision: sha256(bytes) }
}

export type AgentsFileWriteOutcome =
  | { ok: true; fileId: string; revision: string }
  | { ok: false; status: 400 | 404 | 409 | 413; code: string; message: string }

const writeQueues = createTargetQueue()

class AgentsFileRecheckError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message); this.name = 'AgentsFileRecheckError'; this.code = code
  }
}

/** 调用方必须先用 detectAgentsFiles() 校验路径白名单。 */
export function writeAgentsFile(path: string, content: string, beforeReplace?: () => void): void {
  atomicWriteTextFile(resolve(path), content, { mkdir: true, ...(beforeReplace === undefined ? {} : { beforeReplace }) })
}

export async function writeAgentsFileChecked(options: {
  file: AgentsFileCard
  content: string
  expectedRevision: string | null
}): Promise<AgentsFileWriteOutcome> {
  const { file, content, expectedRevision } = options
  const key = CASE_INSENSITIVE_PLATFORM ? file.realPath.toLowerCase() : file.realPath
  return writeQueues.run(key, async () => {
    try {
      const root = storageRoot()
      mkdirSync(root, { recursive: true })
      return await withModuleLock(root, 'agents-file-' + sha256(key), writeCheckedNow)
    } catch (error) {
      if (error instanceof ModuleWriteError && error.code === 'rules-conflict') {
        return { ok: false, status: 409, code: 'agents-file-conflict', message: '指令文件正在保存或锁不可用；请重新读取后再保存' }
      }
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, status: 409, code: 'agents-file-write-failed', message: `写盘失败：${message}` }
    }
  })

  async function writeCheckedNow(): Promise<AgentsFileWriteOutcome> {
    const bytes = Buffer.from(content, 'utf8')
    if (bytes.length > MAX_INSTRUCTION_FILE_BYTES) {
      return {
        ok: false,
        status: 413,
        code: 'agents-file-too-large',
        message: `正文 ${bytes.length} 字节超过 ${MAX_INSTRUCTION_FILE_BYTES} 字节上限，未写盘`,
      }
    }
    const before = readAgentsFileSnapshot(file)
    if (before.status === 'missing') {
      return { ok: false, status: 404, code: 'agents-file-missing', message: '指令文件已不存在（不自动重建）' }
    }
    if (before.status !== 'ready' || before.revision === null) {
      return {
        ok: false,
        status: 409,
        code: 'agents-file-unreadable',
        message: before.message ?? '指令文件当前不可读，未写盘',
      }
    }
    if (before.revision !== expectedRevision) {
      return {
        ok: false,
        status: 409,
        code: 'agents-file-conflict',
        message: '文件已被外部修改，保存被拒绝；请重新读取后再保存',
      }
    }
    if (realPathOf(file.path) !== file.realPath) {
      return { ok: false, status: 409, code: 'agents-file-identity-changed', message: '目标文件身份已变化，未写盘' }
    }
    try {
      replaceVersionedText({
        file: file.realPath,
        expectedRevision,
        read: () => {
          const current = readAgentsFileSnapshot(file)
          if (current.status !== 'ready' || current.revision === null) {
            throw new AgentsFileRecheckError('agents-file-conflict', '文件已被外部修改，保存被拒绝；请重新读取后再保存')
          }
          return { revision: current.revision, value: current }
        },
        prepare: () => content,
        recheck: () => {
          if (realPathOf(file.path) !== file.realPath) {
            throw new AgentsFileRecheckError('agents-file-identity-changed', '目标文件身份已变化，未写盘')
          }
        },
        conflict: () => new AgentsFileRecheckError('agents-file-conflict', '文件已被外部修改，保存被拒绝；请重新读取后再保存'),
        mkdir: true,
      })
    } catch (error) {
      if (error instanceof AgentsFileRecheckError) return { ok: false, status: 409, code: error.code, message: error.message }
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, status: 409, code: 'agents-file-write-failed', message: `写盘失败：${message}` }
    }
    return { ok: true, fileId: file.fileId, revision: sha256(bytes) }
  }
}
