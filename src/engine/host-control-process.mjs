import { hostControlDescriptor } from './host-control-catalog.mjs'

function groupControls(rules) {
  const groups = new Map()
  for (const rule of rules) for (const action of rule.actions) {
    const owner = hostControlDescriptor(action).process
    if (!groups.has(owner)) groups.set(owner, [])
    groups.get(owner).push({ capability: action.capability, value: action.value })
  }
  return groups
}

export function createProcessHostControls(ctx, record) {
  const sources = new Map()
  const disposers = new Map()
  const releaseSource = id => {
    const source = sources.get(id)
    if (!source) return
    for (const release of source.releases.values()) release()
    sources.delete(id)
  }
  const withdraw = () => {
    for (const id of sources.keys()) releaseSource(id)
  }
  const replaceSource = (id, item, rules, groups) => {
    const releases = new Map()
    for (const [owner, actions] of groups) releases.set(owner, owner.state.replace(id, actions))
    releaseSource(id)
    if (releases.size) sources.set(id, { item, rules, releases })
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
      const groups = groupControls(rules)
      for (const owner of groups.keys()) {
        if (!owner.install || disposers.has(owner)) continue
        try { disposers.set(owner, await owner.install(ctx)) } catch {}
      }
      if (!isActive()) {
        await releaseUnused()
        return
      }
      if (sources.get(id)?.item !== item) replaceSource(id, item, rules, groups)
      for (const rule of rules) for (const action of rule.actions) {
        const owner = hostControlDescriptor(action).process
        const status = owner.state.status(action.capability)
        record({ moduleId: id, ruleId: rule.id, actionId: action.id, channel: owner.channel,
          definitionRevision: rule.definitionRevision, outcome: status.available ? 'hit' : 'unavailable',
          identityOutcome: status.available ? 'matched' : 'condition-unavailable', reason: status.reason })
      }
    },
    retain(ids, enabledRules) {
      const retained = new Set(ids)
      for (const id of sources.keys()) if (!retained.has(id)) releaseSource(id)
      for (const [id, allowed] of enabledRules ?? []) {
        const source = sources.get(id)
        if (!source) continue
        const rules = source.rules.filter(rule => allowed.has(rule.id))
        if (rules.length !== source.rules.length) replaceSource(id, undefined, rules, groupControls(rules))
      }
      return releaseUnused()
    },
    withdraw,
    async dispose() {
      withdraw()
      await releaseUnused()
    },
  }
}
