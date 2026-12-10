export const MAX_INSTRUCTION_FILE_BYTES = 64 * 1024

export const INSTRUCTION_FILE_STATUSES = ['ready', 'missing', 'unreadable', 'too-large'] as const

export type InstructionFileStatus = (typeof INSTRUCTION_FILE_STATUSES)[number]

export interface InstructionFileSnapshot {
  fileId: string
  path: string
  displayPath: string
  scope: 'global' | 'project'
  status: InstructionFileStatus
  text: string
  revision: string | null
  message?: string
  agentControl?: {
    enabled: boolean
    controlRules: string[]
  }
}

export interface InstructionContextView {
  contextId: string | null
  cwd: string | null
  source: 'session' | 'deploy-cwd' | 'global-only'
}

export interface InstructionsSnapshot {
  context: InstructionContextView
  files: InstructionFileSnapshot[]
  owner: InstructionsOwnerView
}

export interface InstructionsOwnerView {
  officialInstructions: boolean | null
}

export interface InstructionFileWriteResult {
  fileId: string
  revision: string
}

export interface InstructionPolicyFileOverride {
  enabled?: boolean
  name?: string
}

export interface InstructionPolicy {
  files: Record<string, InstructionPolicyFileOverride>
}

export interface InstructionPolicyPatch {
  files?: Record<string, InstructionPolicyFileOverride | null>
}

export interface InstructionPolicySnapshot {
  policy: InstructionPolicy
  revision: string | null
  exists: boolean
  error?: string
}
