import type { Context } from '@deepseek-ai/cordis'

export function installMcpToolOwners(ctx: Context): () => void

export function mcpToolOwner(definition: unknown): { fiber: object; serverName: string } | undefined
