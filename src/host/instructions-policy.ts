import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { Document, isMap, isScalar, parseDocument, visit } from 'yaml'
import { dshHome, storageRootOf } from './paths.ts'
import { instructionFileIdFromDisplayPath } from './agents-cards.ts'
import { replaceVersionedText } from './versioned-text.ts'
import { ModuleWriteError, withModuleLock } from './module-write.ts'
import type {
  InstructionPolicy,
  InstructionPolicyFileOverride,
  InstructionPolicyPatch,
  InstructionPolicySnapshot,
} from '../shared/instructions.ts'

export type { InstructionPolicy, InstructionPolicyFileOverride, InstructionPolicyPatch, InstructionPolicySnapshot }

const INSTRUCTIONS_POLICY_FILE = 'instructions.yml'

export const INSTRUCTIONS_POLICY_VERSION = 1
const INSTRUCTIONS_POLICY_LOCK = 'instructions'

export type InstructionPolicyWriteOutcome =
  | { ok: true; revision: string; policy: InstructionPolicy }
  | { ok: false; status: 400 | 409; code: string; message: string }

export interface InstructionPolicyRead extends InstructionPolicySnapshot {
  path: string
}

class InstructionPolicyConflict extends Error {}
class InstructionPolicyReadError extends Error {}

const RETIRED_FILE_KEYS = ['order', 'position', 'promotion', 'audience', 'modelScope'] as const
const OVERRIDE_KEYS = ['enabled', 'name'] as const

export function defaultInstructionPolicy(): InstructionPolicy {
  return { files: {} }
}

export function instructionPolicyPath(home: string = dshHome()): string {
  return join(storageRootOf(home), INSTRUCTIONS_POLICY_FILE)
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

type InstructionIdentityProblem = 'missing-baseline' | 'invalid-baseline' | 'unknown-path'
type InstructionIdentity = { fileId: string } | { problem: InstructionIdentityProblem }

interface InstructionIdentityContext {
  baselineIdentity?: unknown
  batchBaselineIdentity?: unknown
  cwd?: string
  home?: string
}

export function instructionFileIdentityOf(path: string, context: InstructionIdentityContext = {}): InstructionIdentity {
  const global = instructionFileIdFromDisplayPath(path, undefined, context.home)
  if (global !== undefined) return { fileId: global }
  if (isAbsolute(path) || path.includes('\0')) return { problem: 'unknown-path' }
  const identity = context.baselineIdentity ?? context.batchBaselineIdentity
  if (identity === undefined || identity === null) return { problem: 'missing-baseline' }
  if (typeof identity !== 'string') return { problem: 'invalid-baseline' }
  if (typeof context.cwd !== 'string') return { problem: 'unknown-path' }
  let projectRoot: string | undefined
  try {
    const parsed: unknown = JSON.parse(identity)
    if (isRecord(parsed) && typeof parsed.projectRoot === 'string' && !parsed.projectRoot.includes('\0')) {
      projectRoot = resolve(context.cwd, parsed.projectRoot)
    }
  } catch {
    return { problem: 'invalid-baseline' }
  }
  if (projectRoot === undefined) return { problem: 'invalid-baseline' }
  const fileId = instructionFileIdFromDisplayPath(path, projectRoot, context.home)
  return fileId === undefined ? { problem: 'unknown-path' } : { fileId }
}

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')

export function validateInstructionPolicyPatch(
  input: unknown,
): { ok: true; patch: InstructionPolicyPatch } | { ok: false; message: string } {
  if (!isRecord(input)) return { ok: false, message: '策略载荷必须是对象' }
  for (const key of Object.keys(input)) {
    if (key !== 'files') {
      return { ok: false, message: `未知字段：${key}` }
    }
  }
  const patch: InstructionPolicyPatch = {}
  if (input.files !== undefined) {
    if (!isRecord(input.files)) return { ok: false, message: 'files 必须是对象' }
    const files: Record<string, InstructionPolicyFileOverride | null> = {}
    for (const [fileId, raw] of Object.entries(input.files)) {
      if (fileId.trim().length === 0) return { ok: false, message: 'files 键必须是非空 fileId' }
      if (raw === null) {
        files[fileId] = null
        continue
      }
      if (!isRecord(raw)) return { ok: false, message: `files.${fileId} 必须是对象或 null` }
      const override: InstructionPolicyFileOverride = {}
      for (const [key, value] of Object.entries(raw)) {
        if (!(OVERRIDE_KEYS as readonly string[]).includes(key)) return { ok: false, message: `files.${fileId} 未知字段：${key}` }
        if (key === 'enabled') {
          if (typeof value !== 'boolean') return { ok: false, message: `files.${fileId}.enabled 必须是布尔值` }
          override.enabled = value
          continue
        }
        if (key === 'name') {
          if (typeof value !== 'string' || value.trim().length === 0) return { ok: false, message: `files.${fileId}.name 必须是非空字符串` }
          override.name = value
          continue
        }
      }
      files[fileId] = override
    }
    patch.files = files
  }
  return { ok: true, patch }
}

export function readInstructionPolicy(file: string = instructionPolicyPath()): InstructionPolicyRead {
  const empty: InstructionPolicyRead = { policy: defaultInstructionPolicy(), revision: null, exists: false, path: file }
  if (!existsSync(file)) return empty
  let bytes: Buffer
  try {
    bytes = readFileSync(file)
  } catch (error) {
    return { ...empty, exists: true, error: `读取指令策略失败：${error instanceof Error ? error.message : String(error)}` }
  }
  const revision = sha256(bytes)
  let raw: string
  try {
    raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return { ...empty, exists: true, revision, error: '指令策略不是合法 UTF-8，已拒绝覆盖' }
  }
  let data: unknown
  try {
    const doc = parseDocument(raw)
    if (doc.errors.length > 0) throw doc.errors[0]
    data = doc.toJS()
  } catch (error) {
    return { ...empty, exists: true, revision, error: `指令策略不是合法 YAML：${error instanceof Error ? error.message : String(error)}` }
  }
  if (!isRecord(data)) return { ...empty, exists: true, revision, error: '指令策略必须是 YAML 映射' }
  const version = data.schemaVersion
  if (version !== undefined && version !== INSTRUCTIONS_POLICY_VERSION) {
    return { ...empty, exists: true, revision, error: `指令策略 schemaVersion 不受支持：${String(version)}` }
  }
  const validated = validateInstructionPolicyPatch(data.files === undefined ? {} : { files: isRecord(data.files)
      ? Object.fromEntries(Object.entries(data.files).map(([id, value]) => [id, isRecord(value)
          ? Object.fromEntries(Object.entries(value).filter(([key]) => !(RETIRED_FILE_KEYS as readonly string[]).includes(key)))
          : value]))
      : data.files })
  if (!validated.ok) return { ...empty, exists: true, revision, error: validated.message }
  const patch = validated.patch
  const policy: InstructionPolicy = {
    files: Object.fromEntries(Object.entries(patch.files ?? {}).flatMap(([fileId, override]) => (override === null ? [] : [[fileId, override]]))),
  }
  return { policy, revision, exists: true, path: file }
}

export function resolveInstructionPolicy(
  policy: InstructionPolicy,
  fileId: string,
): { enabled: boolean; name?: string } {
  const override = policy.files[fileId] ?? {}
  return {
    ...override,
    enabled: override.enabled !== false,
  }
}

function documentFor(file: string): { doc: Document } | { error: string } {
  if (!existsSync(file)) {
    const doc = new Document({})
    doc.commentBefore = ' prompt-tool 指令文件卡策略（独立于预设与 settings）\n'
      + ' files: 按 fileId 保存开关和显示名；enabled:false 只拦截后续官方注入\n'
      + ' 这里不放正文：正文始终在用户自己的 AGENTS.md/CLAUDE.md 里'
    doc.set('schemaVersion', INSTRUCTIONS_POLICY_VERSION)
    return { doc }
  }
  try {
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(file))
    const doc = parseDocument(raw)
    if (doc.errors.length > 0) throw doc.errors[0]
    doc.toJS()
    return { doc }
  } catch (error) {
    return { error: `读取或解析指令策略失败，已拒绝覆盖：${error instanceof Error ? error.message : String(error)}` }
  }
}

export function writeInstructionPolicy(options: {
  patch: unknown
  expectedRevision: string | null
  file?: string
}): InstructionPolicyWriteOutcome {
  const file = options.file ?? instructionPolicyPath()
  try {
    mkdirSync(dirname(file), { recursive: true })
    return withModuleLock(dirname(file), INSTRUCTIONS_POLICY_LOCK, () => writeInstructionPolicyLocked(file, options))
  } catch (error) {
    if (error instanceof ModuleWriteError) {
      return { ok: false, status: 409, code: 'instructions-policy-busy', message: '指令策略正在被另一个进程写入，请稍后重试' }
    }
    throw error
  }
}

function writeInstructionPolicyLocked(file: string, options: {
  patch: unknown
  expectedRevision: string | null
}): InstructionPolicyWriteOutcome {
  const current = readInstructionPolicy(file)
  if (current.error !== undefined) {
    return { ok: false, status: 409, code: 'instructions-policy-unreadable', message: current.error }
  }
  if (current.revision !== options.expectedRevision) {
    return {
      ok: false,
      status: 409,
      code: 'instructions-policy-conflict',
      message: '指令策略已被外部修改，保存被拒绝；请重新读取后再保存',
    }
  }
  const validated = validateInstructionPolicyPatch(options.patch)
  if (!validated.ok) return { ok: false, status: 400, code: 'instructions-policy-invalid', message: validated.message }
  const prepared = documentFor(file)
  if ('error' in prepared) return { ok: false, status: 409, code: 'instructions-policy-unreadable', message: prepared.error }
  const { doc } = prepared
  const patch = validated.patch

  const existingFiles = doc.get('files')
  const retiredMaps = new Set<unknown>(isMap(existingFiles) ? existingFiles.items.flatMap(item => {
    const value = item.value
    return isMap(value) && RETIRED_FILE_KEYS.some(key => value.has(key)) ? [value] : []
  }) : [])
  let sharedRetired = false
  visit(doc, { Alias(_key, alias) {
    const target = alias.resolve(doc)
    if (target === undefined || !retiredMaps.has(target)) return
    sharedRetired = true
    return visit.BREAK
  } })
  if (sharedRetired) return { ok: false, status: 400, code: 'instructions-policy-invalid', message: '退役指令字段被 YAML alias 共享，无法安全清理；请先解除引用' }
  doc.delete('enabled')
  doc.delete('defaults')
  if (isMap(existingFiles)) {
    for (const item of existingFiles.items) {
      if (isMap(item.value)) for (const key of RETIRED_FILE_KEYS) item.value.delete(key)
    }
  }
  if (patch.files !== undefined) {
    // deleteIn 只沿已存在的集合遍历，会抛 Expected YAML collection at files
    // （setIn 会自建中间节点，deleteIn 不会）。
    if (!isMap(doc.get('files'))) doc.setIn(['files'], doc.createNode({}))
    for (const [fileId, override] of Object.entries(patch.files)) {
      if (override === null) {
        doc.deleteIn(['files', fileId])
        continue
      }
      const previous = doc.getIn(['files', fileId], true)
      if (previous === undefined) {
        const created = doc.createNode({})
        doc.setIn(['files', fileId], created)
      } else if (isScalar(previous) && previous.value === null) {
        let referenced = false
        if (previous.anchor !== undefined) {
          visit(doc, { Alias(_key, alias) {
            if (alias.resolve(doc) !== previous) return
            referenced = true
            return visit.BREAK
          } })
        }
        if (referenced) {
          return { ok: false, status: 400, code: 'instructions-policy-invalid', message: `文件 ${fileId} 的空覆盖被 YAML alias 引用，无法安全修改；请先在策略文件中解除该引用` }
        }
        const map = doc.createNode({})
        map.comment = previous.comment
        map.commentBefore = previous.commentBefore
        map.spaceBefore = previous.spaceBefore
        map.anchor = previous.anchor
        doc.setIn(['files', fileId], map)
      }
      for (const [key, value] of Object.entries(override)) {
        if (value === undefined) continue
        if (key === 'enabled' && value === true) doc.deleteIn(['files', fileId, 'enabled'])
        else doc.setIn(['files', fileId, key], value)
      }
      const overrideNode = doc.getIn(['files', fileId])
      if (isMap(overrideNode) && overrideNode.items.length === 0) {
        doc.deleteIn(['files', fileId])
      }
    }
    const files = doc.get('files')
    if (isMap(files) && files.items.length === 0) doc.delete('files')
  }

  let content: string
  try {
    content = doc.toString()
    replaceVersionedText({
      file,
      expectedRevision: current.revision,
      read: () => {
        const next = readInstructionPolicy(file)
        if (next.error !== undefined) throw new InstructionPolicyReadError(next.error)
        return { revision: next.revision, value: next.policy }
      },
      prepare: () => content,
      conflict: () => new InstructionPolicyConflict(),
      mkdir: true,
    })
  } catch (error) {
    if (error instanceof InstructionPolicyConflict) {
      return {
        ok: false,
        status: 409,
        code: 'instructions-policy-conflict',
        message: '指令策略已被外部修改，保存被拒绝；请重新读取后再保存',
      }
    }
    if (error instanceof InstructionPolicyReadError) {
      return { ok: false, status: 409, code: 'instructions-policy-unreadable', message: error.message }
    }
    return {
      ok: false,
      status: 409,
      code: 'instructions-policy-write-failed',
      message: `写入指令策略失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const written = readInstructionPolicy(file)
  if (written.error !== undefined) {
    return { ok: false, status: 409, code: 'instructions-policy-unreadable', message: written.error }
  }
  return { ok: true, revision: written.revision ?? sha256(content), policy: written.policy }
}
