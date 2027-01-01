import type { PromptConfigDraft } from '../prompt-tool-types.ts'
import type { InstructionPolicySnapshot } from '../../shared/instructions.ts'
import type { InstructionDraftPool } from './instruction-drafts.ts'
import { resolveInstructionFilePolicy } from './instruction-policy.ts'

export function projectInstructionCards(
  pool: InstructionDraftPool,
  policy: InstructionPolicySnapshot,
): PromptConfigDraft[] {
  if (pool.contextId === null) return []
  return pool.drafts.filter(draft => draft.contextId === pool.contextId).map(draft => {
    const { fileId, scope, path, displayPath, agentControl } = draft
    return {
      id: `agents-file-${fileId}`,
      sourceKind: 'instruction-file',
      params: { fileId, scope, file: path, displayPath },
      agentControl,
      ...resolveInstructionFilePolicy(policy.policy, fileId),
      text: draft.content,
      contentStatus: draft.status,
      contentMessage: draft.error ?? draft.message,
      contentDirty: draft.content !== draft.savedContent,
      contentConflict: draft.conflict === true ? true : undefined,
      contentSaving: draft.saving === true ? true : undefined,
    }
  })
}
