import type {
  InstructionFileSnapshot,
  InstructionFileStatus,
  InstructionsOwnerView,
  InstructionsSnapshot,
} from '../../shared/instructions.ts'

export interface InstructionDraft {
  fileId: string
  contextId: string | null
  path: string
  displayPath: string
  scope: 'global' | 'project'
  status: InstructionFileStatus
  message?: string
  revision: string | null
  savedContent: string
  content: string
  conflict?: boolean
  error?: string
  saving?: boolean
}

export interface InstructionDraftPool {
  contextId: string | null
  cwd: string | null
  source: 'session' | 'deploy-cwd' | 'global-only'
  latest: number
  drafts: InstructionDraft[]
  owner: InstructionsOwnerView
}

export interface InstructionSaveRequest {
  sessionId?: string
  contextId: string
  fileId: string
  expectedRevision: string | null
  content: string
}

export interface InstructionSaveOutcome {
  fileId: string
  ok: boolean
  revision?: string
  message?: string
  conflict?: boolean
}

export const EMPTY_INSTRUCTION_POOL: InstructionDraftPool = {
  contextId: null,
  cwd: null,
  source: 'global-only',
  latest: 0,
  drafts: [],
  owner: { officialInstructions: null },
}

export const INSTRUCTION_CONFLICT_CODES: readonly string[] = [
  'agents-file-conflict',
  'agents-file-identity-changed',
  'agents-file-unreadable',
  'agents-file-context-stale',
]

export const isInstructionConflictCode = (code: string | undefined): boolean =>
  code !== undefined && INSTRUCTION_CONFLICT_CODES.includes(code)

const draftFromSnapshot = (file: InstructionFileSnapshot, contextId: string | null): InstructionDraft => ({
  fileId: file.fileId,
  contextId,
  path: file.path,
  displayPath: file.displayPath,
  scope: file.scope,
  status: file.status,
  ...(file.message === undefined ? {} : { message: file.message }),
  revision: file.revision,
  savedContent: file.status === 'ready' ? file.text : '',
  content: file.status === 'ready' ? file.text : '',
})

function mergeDraft(draft: InstructionDraft, file: InstructionFileSnapshot, contextId: string | null): InstructionDraft {
  if (file.status !== 'ready') {
    return {
      ...draft,
      contextId,
      path: file.path,
      displayPath: file.displayPath,
      scope: file.scope,
      status: file.status,
      message: file.message,
      saving: false,
      revision: null,
    }
  }
  const dirty = draft.content !== draft.savedContent
  const diskChanged = file.revision !== draft.revision
  if (dirty && diskChanged) {
    return {
      ...draft,
      contextId,
      path: file.path,
      displayPath: file.displayPath,
      scope: file.scope,
      status: 'ready',
      message: file.message,
      saving: false,
      conflict: true,
    }
  }
  if (dirty) return { ...draft, contextId, path: file.path, displayPath: file.displayPath, scope: file.scope, status: 'ready', message: file.message, saving: false }
  return draftFromSnapshot(file, contextId)
}

export function poolFromSnapshot(
  snapshot: InstructionsSnapshot,
  seq: number,
  previous?: InstructionDraftPool,
): InstructionDraftPool {
  const base = previous ?? EMPTY_INSTRUCTION_POOL
  const contextId = snapshot.context.contextId
  const drafts = snapshot.files.map((file) => {
    const existing = base.drafts.find((draft) => draft.fileId === file.fileId)
    return existing === undefined ? draftFromSnapshot(file, contextId) : mergeDraft(existing, file, contextId)
  })
  for (const draft of base.drafts) {
    if (snapshot.files.some((file) => file.fileId === draft.fileId)) continue
    drafts.push({ ...draft, contextId: null, status: 'missing', saving: false, message: '文件不在当前工作区范围或已不存在' })
  }
  return {
    contextId,
    cwd: snapshot.context.cwd,
    source: snapshot.context.source,
    latest: seq,
    drafts,
    owner: snapshot.owner ?? { officialInstructions: null },
  }
}

export function switchInstructionContext(pool: InstructionDraftPool, seq: number): InstructionDraftPool {
  return { ...pool, contextId: null, cwd: null, source: 'global-only', latest: seq, drafts: pool.drafts.map((draft) => ({ ...draft, saving: false })), owner: { officialInstructions: null } }
}

export { isLatest as isCurrentInstructionSeq } from './resource-track.ts'

export function setDraftContent(pool: InstructionDraftPool, fileId: string, content: string): InstructionDraftPool {
  return {
    ...pool,
    drafts: pool.drafts.map((draft) => (
      draft.fileId === fileId ? { ...draft, content, error: undefined } : draft
    )),
  }
}

export function resetDraftFromSnapshot(pool: InstructionDraftPool, file: InstructionFileSnapshot): InstructionDraftPool {
  const existing = pool.drafts.find((draft) => draft.fileId === file.fileId)
  const next = draftFromSnapshot(file, pool.contextId)
  return {
    ...pool,
    drafts: existing === undefined
      ? [...pool.drafts, next]
      : pool.drafts.map((draft) => (draft.fileId === file.fileId ? next : draft)),
  }
}

export const unsavedInstructionDrafts = (pool: InstructionDraftPool): InstructionDraft[] =>
  pool.drafts.filter((draft) => draft.content !== draft.savedContent)

export const canSaveDraft = (pool: InstructionDraftPool, draft: InstructionDraft): boolean =>
  draft.status === 'ready'
  && draft.contextId !== null
  && draft.contextId === pool.contextId
  && draft.revision !== null
  && draft.conflict !== true
  && draft.saving !== true
  && draft.content !== draft.savedContent

export const saveableInstructionDrafts = (pool: InstructionDraftPool): InstructionDraft[] =>
  pool.drafts.filter((draft) => canSaveDraft(pool, draft))

export function instructionSaveRequest(
  pool: InstructionDraftPool,
  fileId: string,
  sessionId?: string,
): InstructionSaveRequest | undefined {
  const draft = pool.drafts.find((entry) => entry.fileId === fileId)
  if (draft === undefined || pool.contextId === null || !canSaveDraft(pool, draft)) return undefined
  return {
    ...(sessionId === undefined || sessionId.length === 0 ? {} : { sessionId }),
    contextId: pool.contextId,
    fileId: draft.fileId,
    expectedRevision: draft.revision,
    content: draft.content,
  }
}

export function isCurrentSaveRequest(pool: InstructionDraftPool, request: InstructionSaveRequest): boolean {
  const draft = pool.drafts.find((entry) => entry.fileId === request.fileId)
  return draft !== undefined && draft.saving === true
    && draft.revision === request.expectedRevision && draft.contextId === request.contextId
}

export function markDraftSaving(pool: InstructionDraftPool, fileId: string, saving: boolean): InstructionDraftPool {
  return {
    ...pool,
    drafts: pool.drafts.map((draft) => (
      draft.fileId === fileId ? { ...draft, saving, ...(saving ? { error: undefined } : {}) } : draft
    )),
  }
}

export function applySaveSuccess(
  pool: InstructionDraftPool,
  fileId: string,
  request: InstructionSaveRequest,
  revision: string,
): InstructionDraftPool {
  return {
    ...pool,
    drafts: pool.drafts.map((draft) => (
      draft.fileId === fileId
        ? { ...draft, savedContent: request.content, revision, saving: false, error: undefined, conflict: undefined }
        : draft
    )),
  }
}

export function applySaveFailure(
  pool: InstructionDraftPool,
  fileId: string,
  message: string,
  options: { conflict?: boolean } = {},
): InstructionDraftPool {
  return {
    ...pool,
    drafts: pool.drafts.map((draft) => (
      draft.fileId === fileId
        ? { ...draft, saving: false, error: message, ...(options.conflict === true ? { conflict: true } : {}) }
        : draft
    )),
  }
}

export function applySaveOutcomes(
  pool: InstructionDraftPool,
  results: readonly InstructionSaveOutcome[],
  requests: ReadonlyMap<string, InstructionSaveRequest>,
): InstructionDraftPool {
  let next = pool
  for (const result of results) {
    const request = requests.get(result.fileId)
    if (request !== undefined && !isCurrentSaveRequest(next, request)) continue
    if (result.ok && result.revision !== undefined) {
      if (request !== undefined) next = applySaveSuccess(next, result.fileId, request, result.revision)
      else next = markDraftSaving(next, result.fileId, false)
    } else {
      next = applySaveFailure(next, result.fileId, result.message ?? '保存失败', { conflict: result.conflict === true })
    }
  }
  return next
}
