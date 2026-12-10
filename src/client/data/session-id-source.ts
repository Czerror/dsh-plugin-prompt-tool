export interface SessionIdSessionsLike {
  scopeOf(ctx: object): string | undefined
}

export interface ScopeBindingLike {
  readonly key?: string | undefined
  readonly ctx?: unknown
}

export interface SessionIdAdapterLike {
  readonly current: {
    getSnapshot(): ScopeBindingLike
    subscribe(listener: () => void): () => void
  }
}

export function readCurrentSessionId(adapter: SessionIdAdapterLike, sessions: SessionIdSessionsLike): string | undefined {
  const binding = adapter.current.getSnapshot()
  const scopeCtx = binding.ctx
  if (typeof scopeCtx === 'object' && scopeCtx !== null) {
    const viaScope = sessions.scopeOf(scopeCtx)
    if (viaScope !== undefined && viaScope.length > 0) return viaScope
  }
  const key = binding.key
  return key === undefined || key.length === 0 ? undefined : key
}

export function subscribeSessionIdChange(
  adapter: SessionIdAdapterLike,
  sessions: SessionIdSessionsLike,
  onChange: () => void,
): () => void {
  let last = readCurrentSessionId(adapter, sessions)
  return adapter.current.subscribe(() => {
    const next = readCurrentSessionId(adapter, sessions)
    if (next === last) return
    last = next
    onChange()
  })
}
