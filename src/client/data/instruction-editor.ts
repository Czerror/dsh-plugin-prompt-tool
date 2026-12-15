import type { PromptConfigDraft } from '../prompt-tool-types.ts'
import type { PromptToolTranslate } from '../locales.ts'
import type { BridgeResponse } from '../../shared/bridge-contract.ts'
import type {
  InstructionPolicyFileOverride,
  InstructionPolicyPatch,
  InstructionPolicySnapshot,
  InstructionsSnapshot,
} from '../../shared/instructions.ts'
import {
  applySaveOutcomes,
  EMPTY_INSTRUCTION_POOL,
  instructionSaveRequest,
  isCurrentInstructionSeq,
  isCurrentSaveRequest,
  isInstructionConflictCode,
  markDraftSaving,
  poolFromSnapshot,
  resetDraftFromSnapshot,
  saveableInstructionDrafts,
  setDraftContent,
  switchInstructionContext,
  unsavedInstructionDrafts,
  type InstructionDraft,
  type InstructionDraftPool,
  type InstructionSaveOutcome,
  type InstructionSaveRequest,
} from './instruction-drafts.ts'
import { EMPTY_INSTRUCTION_POLICY_SNAPSHOT, instructionPolicyPatchForFile } from './instruction-policy.ts'
import { instructionShellsFrom, projectInstructionCards } from './instruction-cards.ts'
import { createSerialTaskQueue } from './save-queue.ts'

type BridgeCall = typeof import('./bridge-client.ts').bridgeCall

interface InstructionEditorDependencies {
  t: PromptToolTranslate
  policyState?: ReturnType<typeof createInstructionPolicyState>
  request: BridgeCall
  sessionId: () => string | undefined
  notify: (kind: 'ok' | 'error', ...message: Parameters<PromptToolTranslate>) => void
  onChange: () => void
}

export interface InstructionIngestInput {
  instructions?: InstructionsSnapshot
  promptConfigs?: { promptConfigs?: unknown[] }
  policyResult: BridgeResponse<'instructionsPolicy'>
  expectPolicy: InstructionPolicySnapshot
}

interface InstructionEditor {
  getPool: () => InstructionDraftPool
  getPolicy: () => InstructionPolicySnapshot
  projectCards: () => PromptConfigDraft[]
  clearShells: () => void
  switchSession: (sessionId: string | undefined) => void
  ingestSnapshot: (input: InstructionIngestInput) => { stranded: InstructionDraft[] }
  patchText: (fileId: string, text: string) => boolean
  saveFiles: (fileIds?: readonly string[]) => Promise<boolean>
  savePolicy: (patch: InstructionPolicyPatch) => Promise<boolean>
  updatePolicy: (fileId: string, override: InstructionPolicyFileOverride | null) => Promise<boolean>
  reloadFile: (fileId: string) => Promise<void>
}

const parsePolicy = (res: BridgeResponse<'instructionsPolicy'>, t: PromptToolTranslate): InstructionPolicySnapshot => {
  const value = res.ok ? res.value : undefined
  if (value?.policy === undefined) {
    return {
      ...EMPTY_INSTRUCTION_POLICY_SNAPSHOT,
      error: t('instructions.policyReadFailed', { reason: res.ok ? t('instructions.policyMissing') : res.message ?? t('store.bridgeUnavailable') }),
    }
  }
  return {
    policy: value.policy,
    revision: value.revision ?? null,
    exists: value.exists === true,
    ...(value.error === undefined ? {} : { error: value.error }),
  }
}

export function createInstructionPolicyState(changed: () => void) {
  let snapshot = EMPTY_INSTRUCTION_POLICY_SNAPSHOT
  return {
    get: () => snapshot,
    set(next: InstructionPolicySnapshot) { snapshot = next; changed() },
    queue: createSerialTaskQueue(),
  }
}

export function createInstructionEditor(deps: InstructionEditorDependencies): InstructionEditor {
  const { t } = deps
  let pool: InstructionDraftPool = EMPTY_INSTRUCTION_POOL
  const policy = deps.policyState ?? createInstructionPolicyState(deps.onChange)
  let shells: PromptConfigDraft[] = []
  let seq = 0
  let session: string | undefined
  const activeSaves = new Map<string, { request: InstructionSaveRequest; completion: PromiseWithResolvers<string | undefined> }>()

  const setPool = (next: InstructionDraftPool): void => { pool = next; deps.onChange() }

  const editor: InstructionEditor = {
    getPool: () => pool,
    getPolicy: policy.get,
    projectCards: () => projectInstructionCards(shells, pool, policy.get(), t),
    clearShells: () => { shells = []; deps.onChange() },
    switchSession: (sessionId) => {
      if (sessionId === session) return
      session = sessionId
      shells = []
      setPool(switchInstructionContext(pool, ++seq))
    },
    ingestSnapshot: (input) => {
      let stranded: InstructionDraft[] = []
      if (input.instructions !== undefined) {
        setPool(poolFromSnapshot(input.instructions, ++seq, t, pool))
        const visible = new Set(input.instructions.files.map((file) => file.fileId))
        stranded = unsavedInstructionDrafts(pool).filter((draft) => !visible.has(draft.fileId))
      }
      if (policy.get() === input.expectPolicy) policy.set(parsePolicy(input.policyResult, t))
      if (input.promptConfigs !== undefined) {
        shells = instructionShellsFrom(input.promptConfigs.promptConfigs)
        deps.onChange()
      }
      return { stranded }
    },
    patchText: (fileId, text) => {
      const draft = pool.drafts.find((entry) => entry.fileId === fileId)
      if (draft === undefined || draft.content === text) return false
      setPool(setDraftContent(pool, fileId, text))
      return true
    },
    saveFiles: async (fileIds) => {
      const snapshot = pool
      const sessionId = deps.sessionId()
      const isCurrent = (): boolean => isCurrentInstructionSeq(pool, snapshot.latest)
        && pool.contextId === snapshot.contextId
        && sessionId === deps.sessionId() && sessionId === session
      const fileId = fileIds?.length === 1 ? fileIds[0] : undefined
      if (fileId !== undefined) {
        const active = activeSaves.get(fileId)
        if (active && isCurrentSaveRequest(pool, active.request)) {
          if (!isCurrent()) return false
          const content = snapshot.drafts.find(draft => draft.fileId === fileId)?.content
          const revision = await active.completion.promise
          if (revision === undefined || !isCurrent()) return false
          if (content === active.request.content) return true
          const current = pool.drafts.find(draft => draft.fileId === fileId)
          if (current === undefined || current.revision !== revision || current.contextId !== snapshot.contextId
            || current.conflict || current.error || current.content !== content) return false
          return editor.saveFiles([fileId])
        }
      }
      const pending = unsavedInstructionDrafts(snapshot)
        .filter((draft) => fileIds === undefined || fileIds.includes(draft.fileId))
      if (pending.length === 0) return true
      const targets = saveableInstructionDrafts(snapshot)
        .filter((draft) => fileIds === undefined || fileIds.includes(draft.fileId))
      if (!isCurrent()) return false
      const requests = new Map(targets.flatMap((draft) => {
        const request = instructionSaveRequest(pool, draft.fileId, sessionId)
        return request === undefined ? [] : [[draft.fileId, request] as const]
      }))
      const saves = [...requests.values()].map(request => ({ request, completion: Promise.withResolvers<string | undefined>() }))
      for (const save of saves) {
        activeSaves.set(save.request.fileId, save)
        setPool(markDraftSaving(pool, save.request.fileId, true))
      }
      const results: InstructionSaveOutcome[] = pending.filter((draft) => !requests.has(draft.fileId)).map((draft) => ({
        fileId: draft.fileId, ok: false, message: draft.error ?? draft.message ?? t('instructions.notWritable'),
      }))
      try {
        for (const save of saves) {
          const { request, completion } = save
          const { fileId } = request
          if (!isCurrent()) return false
          if (!isCurrentSaveRequest(pool, request)) {
            results.push({ fileId, ok: false, message: t('instructions.saveSkipped') })
            continue
          }
          const res = await deps.request(t, 'agentsFile', request)
          if (!isCurrent()) return false
          if (!isCurrentSaveRequest(pool, request)) {
            results.push({ fileId, ok: false, message: t('instructions.saveIgnored') })
            continue
          }
          const result: InstructionSaveOutcome = res.ok && typeof res.value.revision === 'string'
            ? { fileId, ok: true, revision: res.value.revision }
            : { fileId, ok: false, message: res.ok ? t('instructions.noRevision') : res.message ?? t('instructions.writeFailed'), conflict: !res.ok && isInstructionConflictCode(res.code) }
          results.push(result)
          setPool(applySaveOutcomes(pool, [result], requests, t))
          if (activeSaves.get(fileId) === save) activeSaves.delete(fileId)
          completion.resolve(result.ok ? result.revision : undefined)
        }
      } finally {
        for (const save of saves) {
          if (activeSaves.get(save.request.fileId) === save) activeSaves.delete(save.request.fileId)
          save.completion.resolve(undefined)
        }
      }
      const failures = results.filter((result) => !result.ok)
      if (failures.length > 0) {
        const label = (fileId: string): string => pool.drafts.find((draft) => draft.fileId === fileId)?.displayPath ?? fileId
        const details = failures.map(failure => `${label(failure.fileId)}: ${failure.message ?? t('instructions.writeFailed')}`).join('; ')
        deps.notify('error', 'instructions.saveFailed', { count: failures.length, total: results.length, details })
        return false
      }
      deps.notify('ok', 'instructions.saved', { count: results.length })
      return true
    },
    savePolicy: (patch) => policy.queue.enqueue(async () => {
      const current = policy.get()
      if (current.error !== undefined) {
        deps.notify('error', 'instructions.policyReadOnly', { reason: current.error })
        return false
      }
      const res = await deps.request(t, 'instructionsPolicy', { policy: patch, expectedRevision: current.revision })
      if (policy.get() !== current) return false
      if (!res.ok || res.value.policy === undefined || res.value.error !== undefined) {
        deps.notify('error', 'instructions.policySaveFailed', { reason: res.ok ? res.value.error ?? t('instructions.policyMissing') : res.message ?? t('store.bridgeUnavailable') })
        return false
      }
      policy.set({ policy: res.value.policy, revision: res.value.revision, exists: res.value.exists })
      deps.notify('ok', 'instructions.policySaved')
      return true
    }),
    updatePolicy: (fileId, override) => editor.savePolicy(instructionPolicyPatchForFile(fileId, override)),
    reloadFile: async (fileId) => {
      const sessionId = deps.sessionId()
      const snapshot = pool
      const draft = snapshot.drafts.find((entry) => entry.fileId === fileId)
      if (snapshot.contextId === null || draft?.contextId !== snapshot.contextId || sessionId !== session) return
      const res = await deps.request(t, 'instructions', sessionId === undefined ? {} : { sessionId })
      if (sessionId !== deps.sessionId() || !isCurrentInstructionSeq(pool, snapshot.latest)
        || pool.contextId !== snapshot.contextId) return
      if (pool.drafts.find((entry) => entry.fileId === fileId) !== draft) {
        deps.notify('error', 'instructions.draftChanged')
        return
      }
      if (!res.ok || res.value.instructions === undefined) {
        deps.notify('error', 'instructions.reloadFailed', { reason: res.ok ? t('instructions.noSnapshot') : res.message ?? t('store.bridgeUnavailable') })
        return
      }
      if (res.value.instructions.context.contextId !== snapshot.contextId) {
        deps.notify('error', 'instructions.contextChanged')
        return
      }
      const file = res.value.instructions.files.find((entry) => entry.fileId === fileId)
      if (file === undefined) {
        deps.notify('error', 'instructions.outOfScope')
        return
      }
      setPool(resetDraftFromSnapshot(pool, file))
      deps.notify('ok', 'instructions.reloaded', { path: file.displayPath })
    },
  }
  return editor
}
