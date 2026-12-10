import { isDelegated } from './shared.mjs'

export function capabilityAudience(agent) {
  return isDelegated(agent?.session) ? 'subagent' : 'main'
}

export function createAgentCapability(mount) {
  const states = new Map()

  const release = (session) => {
    const state = states.get(session)
    if (state === undefined) return
    states.delete(session)
    state.effectDispose?.()
    for (const dispose of state.disposers.splice(0)) {
      try { dispose() } catch {}
    }
  }
  const releaseAll = () => { for (const session of Array.from(states.keys())) release(session) }

  const sync = (agent, key) => {
    const session = agent?.session
    const scope = agent?.ctx
    if (session === undefined || scope === undefined) return undefined
    const existing = states.get(session)
    if (existing !== undefined && existing.scope === scope && existing.key === key) return existing
    const mounted = mount(agent)
    if (mounted === undefined) return existing
    release(session)
    const state = { scope, key, disposers: mounted.disposers ?? [], data: mounted.data ?? {}, effectDispose: undefined }
    states.set(session, state)
    if (typeof scope.effect === 'function') {
      state.effectDispose = scope.effect(() => () => { if (states.get(session) === state) release(session) })
    }
    return state
  }

  return {
    sync,
    get: (session) => states.get(session),
    release,
    releaseAll,
  }
}
