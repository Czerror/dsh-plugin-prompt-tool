import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { isMap, isNode, isScalar, parseDocument } from 'yaml'
import { dshHome, storageRootOf } from './paths.ts'
import { instructionFileIdFromDisplayPath } from './agents-cards.ts'
import { replaceVersionedText } from './versioned-text.ts'
import { failureReason, record as isRecord, revisionOf as sha256, ModuleWriteError, serializeWithoutSharedAlias, withModuleLock } from './module-write.ts'
import type {
  InstructionPolicy,
  InstructionPolicyFileOverride,
  InstructionPolicyPatch,
  InstructionPolicySnapshot,
} from '../shared/instructions.ts'

const INSTRUCTIONS_POLICY_FILE = 'instructions.yml'

const INSTRUCTIONS_POLICY_VERSION = 1
const INSTRUCTIONS_POLICY_LOCK = 'instructions'

type InstructionPolicyWriteOutcome =
  | { ok: true; revision: string; policy: InstructionPolicy }
  | { ok: false; status: 400 | 409; code: string; message: string }

interface InstructionPolicyRead extends InstructionPolicySnapshot {
  path: string
}

class InstructionPolicyConflict extends Error {}
class InstructionPolicyReadError extends Error {}

const RETIRED_FILE_KEYS = ['order', 'position', 'promotion', 'audience', 'modelScope'] as const
const OVERRIDE_KEYS = ['enabled', 'name'] as const

function defaultInstructionPolicy(): InstructionPolicy {
  return { files: {} }
}

export function instructionPolicyPath(home: string = dshHome()): string {
  return join(storageRootOf(home), INSTRUCTIONS_POLICY_FILE)
}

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

function validateInstructionPolicyPatch(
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
  const { doc: _doc, ...snapshot } = readPolicyFile(file)
  return snapshot
}

function readPolicyFile(file: string): InstructionPolicyRead & { doc?: ReturnType<typeof parseDocument> } {
  const empty: InstructionPolicyRead = { policy: defaultInstructionPolicy(), revision: null, exists: false, path: file }
  if (!existsSync(file)) return empty
  let bytes: Buffer
  try {
    bytes = readFileSync(file)
  } catch (error) {
    return { ...empty, exists: true, error: `读取指令策略失败：${failureReason(error)}` }
  }
  const revision = sha256(bytes)
  let raw: string
  try {
    raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return { ...empty, exists: true, revision, error: '指令策略不是合法 UTF-8，已拒绝覆盖' }
  }
  let data: unknown, doc: ReturnType<typeof parseDocument>
  try {
    doc = parseDocument(raw)
    if (doc.errors.length > 0) throw doc.errors[0]
    data = doc.toJS()
  } catch (error) {
    return { ...empty, exists: true, revision, error: `指令策略不是合法 YAML：${failureReason(error)}` }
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
  return { policy, revision, exists: true, path: file, doc }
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

function newPolicyDocument() {
  const doc = parseDocument(`schemaVersion: ${INSTRUCTIONS_POLICY_VERSION}\n`)
  doc.commentBefore = ' prompt-tool 指令文件卡策略（独立于预设与 settings）\n'
    + ' files: 按 fileId 保存开关和显示名；enabled:false 只拦截后续官方注入\n'
    + ' 这里不放正文：正文始终在用户自己的 AGENTS.md/CLAUDE.md 里'
  return doc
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
  const current = readPolicyFile(file)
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
  const doc = current.doc ?? newPolicyDocument()
  const expected = doc.toJS() as Record<string, unknown>
  const files = { ...expected.files as InstructionPolicyPatch['files'], ...current.policy.files }
  const existingFiles = doc.get('files')
  for (const key of ['enabled', 'defaults']) {
    delete expected[key]
    doc.delete(key)
  }
  if (isMap(existingFiles)) {
    for (const item of existingFiles.items) {
      if (isMap(item.value)) for (const key of RETIRED_FILE_KEYS) item.value.delete(key)
    }
  }
  if (existingFiles !== undefined || validated.patch.files !== undefined) expected.files = files
  if (validated.patch.files !== undefined) {
    // deleteIn 只沿已存在的集合遍历，会抛 Expected YAML collection at files
    // （setIn 会自建中间节点，deleteIn 不会）。
    if (!isMap(existingFiles)) doc.set('files', doc.createNode({}))
    for (const [fileId, override] of Object.entries(validated.patch.files)) {
      const next = { ...files[fileId], ...override }
      if (override?.enabled === true) delete next.enabled
      if (override === null || !Object.keys(next).length) {
        delete files[fileId]
        doc.deleteIn(['files', fileId])
        continue
      }
      files[fileId] = next
      const previous = doc.getIn(['files', fileId], true)
      if (isMap(previous)) {
        for (const [key, value] of Object.entries(override)) {
          if (Object.hasOwn(next, key)) previous.set(key, value)
          else previous.delete(key)
        }
      } else {
        const map = doc.createNode(next)
        if (isNode(previous)) {
          map.comment = previous.comment
          map.commentBefore = previous.commentBefore
          map.spaceBefore = previous.spaceBefore
          if (isScalar(previous)) map.anchor = previous.anchor
        }
        doc.setIn(['files', fileId], map)
      }
    }
    if (!Object.keys(files).length) {
      delete expected.files
      doc.delete('files')
    }
  }

  let content: string
  try {
    content = serializeWithoutSharedAlias(doc, expected, 'YAML 共享引用会改变其他指令策略，请先解除引用')
    replaceVersionedText({
      file,
      expectedRevision: current.revision,
      read: () => {
        const next = readInstructionPolicy(file)
        if (next.error !== undefined) throw new InstructionPolicyReadError(next.error)
        return next
      },
      text: content,
      conflict: () => new InstructionPolicyConflict(),
      mkdir: true,
    })
  } catch (error) {
    if (error instanceof ModuleWriteError && error.code === 'shared-alias') {
      return { ok: false, status: 400, code: 'instructions-policy-invalid', message: error.message }
    }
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
      message: `写入指令策略失败：${failureReason(error)}`,
    }
  }
  const written = readInstructionPolicy(file)
  if (written.error !== undefined) {
    return { ok: false, status: 409, code: 'instructions-policy-unreadable', message: written.error }
  }
  return { ok: true, revision: written.revision ?? sha256(content), policy: written.policy }
}
