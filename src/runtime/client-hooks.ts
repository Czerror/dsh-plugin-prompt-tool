import { isDeepStrictEqual } from 'node:util'
import type { ClientHook } from '../shared/client-hooks.ts'

export function createClientHooks() {
  let current: readonly ClientHook[] = []
  const listeners = new Set<(hooks: readonly ClientHook[]) => void>()
  return {
    publish(hooks: readonly ClientHook[]) {
      if (isDeepStrictEqual(hooks, current)) return
      current = hooks
      for (const listener of listeners) listener(current)
    },
    snapshot: () => current,
    subscribe(listener: (hooks: readonly ClientHook[]) => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

export type ClientHooks = ReturnType<typeof createClientHooks>
