import { hostControlDescriptor } from './host-control-catalog.mjs'

export function createProcessHostControls(ctx, record) {
  const sources = new Map()
  const disposers = new Map()
  const releaseSource = id => {
    const source = sources.get(id)
    if (!source) return
    for (const release of source.releases.values()) release()
    sources.delete(id)
  }
  const releaseUnused = () => {
    if (!disposers.size) return
    const unused = new Set(disposers.keys())
    for (const source of sources.values()) for (const owner of source.releases.keys()) unused.delete(owner)
    if (!unused.size) return
    return Promise.all(Array.from(unused, async owner => {
      const dispose = disposers.get(owner)
      disposers.delete(owner)
      await dispose()
    }))
  }
  return {
    async publish(id, item, isActive) {
      const rules = item?.rules.filter(rule => rule.executionScope === 'process' && rule.enabled !== false) ?? []
      const groups = new Map()
      for (const rule of rules) for (const action of rule.actions) {
        const owner = hostControlDescriptor(action).process
        if (!groups.has(owner)) groups.set(owner, [])
        groups.get(owner).push({ capability: action.capability, value: action.value })
      }
      for (const owner of groups.keys()) {
        if (!owner.install || disposers.has(owner)) continue
        try { disposers.set(owner, await owner.install(ctx)) } catch {}
      }
      if (!isActive()) {
        await releaseUnused()
        return
      }
      if (sources.get(id)?.item !== item) {
        const releases = new Map()
        for (const [owner, actions] of groups) releases.set(owner, owner.state.replace(id, actions))
        releaseSource(id)
        if (releases.size) sources.set(id, { item, releases })
      }
      for (const rule of rules) for (const action of rule.actions) {
        const owner = hostControlDescriptor(action).process
        const status = owner.state.status(action.capability)
        record({ moduleId: id, ruleId: rule.id, actionId: action.id, channel: owner.channel,
          definitionRevision: rule.definitionRevision, outcome: status.available ? 'hit' : 'unavailable',
          identityOutcome: status.available ? 'matched' : 'condition-unavailable', reason: status.reason })
      }
    },
    retain(ids) {
      const retained = new Set(ids)
      for (const id of sources.keys()) if (!retained.has(id)) releaseSource(id)
      return releaseUnused()
    },
    withdraw() {
      for (const id of sources.keys()) releaseSource(id)
    },
    async dispose() {
      for (const id of sources.keys()) releaseSource(id)
      await releaseUnused()
    },
  }
}
