import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'

export function installRegistryRoots(ctx: Context): () => void
export function ensureProgramRoot(agent: Agent): Promise<boolean>
