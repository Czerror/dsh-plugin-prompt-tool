import type {
  InstructionPolicy,
  InstructionPolicyFileOverride,
  InstructionPolicyPatch,
  InstructionPolicySnapshot,
} from '../../shared/instructions.ts'

export type InstructionPolicyView = Omit<InstructionPolicySnapshot, 'exists'>

export const EMPTY_INSTRUCTION_POLICY_SNAPSHOT: InstructionPolicyView = {
  policy: { files: {} },
  revision: null,
}

export function resolveInstructionFilePolicy(
  policy: InstructionPolicy,
  fileId: string,
): { enabled: boolean; name?: string } {
  const override = policy.files?.[fileId] ?? {}
  return {
    ...(override.name === undefined ? {} : { name: override.name }),
    enabled: override.enabled !== false,
  }
}

export function instructionPolicyPatchForFile(
  fileId: string,
  override: InstructionPolicyFileOverride | null,
): InstructionPolicyPatch {
  return { files: { [fileId]: override } }
}
