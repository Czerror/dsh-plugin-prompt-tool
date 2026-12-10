import type {
  InstructionPolicy,
  InstructionPolicyFileOverride,
  InstructionPolicyPatch,
  InstructionPolicySnapshot,
} from '../../shared/instructions.ts'

export const EMPTY_INSTRUCTION_POLICY_SNAPSHOT: InstructionPolicySnapshot = {
  policy: { files: {} },
  revision: null,
  exists: false,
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
