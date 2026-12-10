export interface SessionLike {
  header?: { delegationDepth?: number } | null
}

export function isDelegated(session: SessionLike | null | undefined): boolean

export const PROMOTE_EVENTS: {
  'tool-call': string[]
  'assistant-message': string[]
  either: string[]
}

export type WarnOnce = (message: string, key?: string) => void

export function createWarnOnce(ctx: { logger?: { warn(message: string): void } } | undefined, pluginName: string): WarnOnce
