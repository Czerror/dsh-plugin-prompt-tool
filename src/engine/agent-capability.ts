import type { Agent } from '@deepseek-ai/dsh-agent'
import { isDelegated, type SessionLike } from './shared.ts'

export function capabilityAudience(agent?: { session?: SessionLike }) {
  return isDelegated(agent?.session) ? 'subagent' : 'main'
}

type Dispose = () => void
interface State<T> {
  scope: Agent['ctx']
  key: string
  disposers: Dispose[]
  data: Partial<T>
  effectDispose?: Dispose
}

export function createAgentCapability<T extends object>(mount: (agent: Agent) => { disposers?: Dispose[]; data?: T } | undefined) {
  const states = new Map<Agent['session'], State<T>>()

  const release = (session: Agent['session']) => {
    const state = states.get(session)
    if (state === undefined) return
    states.delete(session)
    state.effectDispose?.()
    for (const dispose of state.disposers.splice(0)) {
      try { dispose() } catch {}
    }
  }
  const releaseAll = () => { for (const session of Array.from(states.keys())) release(session) }

  const sync = (agent: Agent, key: string) => {
    const session = agent?.session
    const scope = agent?.ctx
    if (session === undefined || scope === undefined) return undefined
    const existing = states.get(session)
    if (existing !== undefined && existing.scope === scope && existing.key === key) return existing
    const mounted = mount(agent)
    if (mounted === undefined) return existing
    release(session)
    const state: State<T> = { scope, key, disposers: mounted.disposers ?? [], data: mounted.data ?? {}, effectDispose: undefined }
    states.set(session, state)
    if (typeof scope.effect === 'function') {
      state.effectDispose = scope.effect(() => () => { if (states.get(session) === state) release(session) })
    }
    return state
  }

  return {
    sync,
    get: (session: Agent['session']) => states.get(session),
    release,
    releaseAll,
  }
}
