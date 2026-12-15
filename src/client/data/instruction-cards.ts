import type { PromptConfigDraft } from '../prompt-tool-types.ts'
import type { PromptToolTranslate } from '../locales.ts'
import type { InstructionPolicySnapshot } from '../../shared/instructions.ts'
import type { InstructionDraftPool } from './instruction-drafts.ts'
import { instructionFileIdOf } from './prompt-config-content.ts'
import { resolveInstructionFilePolicy } from './instruction-policy.ts'

function instructionPolicyFields(
  resolved: { enabled: boolean; name?: string },
): Partial<PromptConfigDraft> {
  return {
    enabled: resolved.enabled,
    ...(resolved.name === undefined ? {} : { name: resolved.name }),
  }
}

function withoutSnapshotCopies(config: PromptConfigDraft): PromptConfigDraft {
  if (config.params === undefined) return config
  const { text: _text, revision: _revision, readStatus: _readStatus, readMessage: _readMessage, ...params } = config.params
  return { ...config, params }
}

export function instructionShellsFrom(cards: readonly unknown[] | undefined): PromptConfigDraft[] {
  if (!Array.isArray(cards)) return []
  return cards.filter((config): config is PromptConfigDraft =>
    config !== null && typeof config === 'object'
    && instructionFileIdOf(config as PromptConfigDraft) !== undefined)
}

export function projectInstructionCards(
  shells: readonly PromptConfigDraft[],
  pool: InstructionDraftPool,
  policy: InstructionPolicySnapshot,
  t: PromptToolTranslate,
): PromptConfigDraft[] {
  return shells.map((config) => {
    const fileId = instructionFileIdOf(config)
    if (fileId === undefined) return config
    const resolved = resolveInstructionFilePolicy(policy.policy, fileId)
    const draft = pool.drafts.find((entry) => entry.fileId === fileId)
    if (draft === undefined) {
      return {
        ...withoutSnapshotCopies(config),
        ...instructionPolicyFields(resolved),
        text: '',
        contentStatus: 'unreadable' as const,
        contentMessage: t('instructions.noContent'),
        contentDirty: undefined,
        contentConflict: undefined,
        contentSaving: undefined,
      }
    }
    const message = draft.error ?? draft.message
    return {
      ...withoutSnapshotCopies(config),
      ...instructionPolicyFields(resolved),
      text: draft.content,
      contentStatus: draft.status,
      contentMessage: message,
      contentDirty: draft.content !== draft.savedContent,
      contentConflict: draft.conflict === true ? true : undefined,
      contentSaving: draft.saving === true ? true : undefined,
    }
  })
}
