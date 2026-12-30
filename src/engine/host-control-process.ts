import type { Context } from '@deepseek-ai/cordis'
import type { RulePlan } from './rule-spec.ts'
import { isClientHook, type ClientHook } from '../shared/client-hooks.ts'
import { hostControlDescriptor, type ProcessControl } from './host-control-catalog.ts'

export interface ProcessAction { capability: unknown; value: unknown }
interface ProcessReport {
  moduleId: string; ruleId: string; actionId: string; channel: string
  definitionRevision?: string; outcome: 'hit' | 'unavailable'
  identityOutcome: 'matched' | 'condition-unavailable'; reason: string
}
type Item = { rules: RulePlan } | null
type Releases = Map<ProcessControl, () => void>

function groupControls(rules: RulePlan) {
  const groups = new Map<ProcessControl, ProcessAction[]>()
  const hooks: ClientHook[] = []
  let models = false
  for (const rule of rules) for (const action of rule.actions) {
    const owner = hostControlDescriptor(action)!.process!
    const control = { capability: action.capability, value: action.value }
    if ('state' in owner) {
      if (!groups.has(owner)) groups.set(owner, [])
      groups.get(owner)!.push(control)
    } else if (owner.channel === 'llm/models-updated') models = true
    else if (isClientHook(control)) hooks.push(control)
  }
  return { groups, hooks, models }
}

export function createProcessHostControls(ctx: Context, record: (record: ProcessReport) => void,
  publishHooks: (models: boolean, hooks: ClientHook[]) => void) {
  const sources = new Map<string, { item: Item | undefined; rules: RulePlan; releases: Releases; hooks: ClientHook[]; models: boolean }>()
  let publishedHooks = false
  const flushHooks = (ids: readonly string[]) => {
    if (!sources.size && !publishedHooks) return
    const models = ids.some(id => sources.get(id)?.models)
    const hooks = ids.flatMap(id => sources.get(id)?.hooks ?? [])
    if (!publishedHooks && !models && !hooks.length) return
    publishedHooks = models || hooks.length > 0
    publishHooks(models, hooks)
  }
  const disposers = new Map<ProcessControl, () => Promise<void>>()
  const releaseSource = (id: string) => {
    const source = sources.get(id)
    if (!source) return
    for (const release of source.releases.values()) release()
    sources.delete(id)
  }
  const withdraw = () => {
    for (const id of sources.keys()) releaseSource(id)
    flushHooks([])
  }
  const replaceSource = (id: string, item: Item | undefined, rules: RulePlan, { groups, hooks, models }: ReturnType<typeof groupControls>) => {
    const releases: Releases = new Map()
    for (const [owner, actions] of groups) releases.set(owner, owner.state.replace(id, actions))
    releaseSource(id)
    if (rules.length) sources.set(id, { item, rules, releases, hooks, models })
  }
  const releaseUnused = () => {
    if (!disposers.size) return
    const unused = new Set(disposers.keys())
    for (const source of sources.values()) for (const owner of source.releases.keys()) unused.delete(owner)
    if (!unused.size) return
    return Promise.all(Array.from(unused, async owner => {
      const dispose = disposers.get(owner)!
      disposers.delete(owner)
      await dispose()
    }))
  }
  return {
    async publish(id: string, item: Item, isActive: () => boolean) {
      const rules = item?.rules.filter(rule => rule.executionScope === 'process' && rule.enabled !== false) ?? []
      const controls = groupControls(rules)
      for (const owner of controls.groups.keys()) {
        if (disposers.has(owner)) continue
        try { disposers.set(owner, await owner.install(ctx)) } catch {}
      }
      if (!isActive()) {
        await releaseUnused()
        return
      }
      if (sources.get(id)?.item !== item) replaceSource(id, item, rules, controls)
      for (const rule of rules) for (const action of rule.actions) {
        const owner = hostControlDescriptor(action)!.process!
        const status = 'state' in owner ? owner.state.status(action.capability) : { available: true, reason: '规则已启用' }
        record({ moduleId: id, ruleId: rule.id, actionId: action.id, channel: owner.channel,
          definitionRevision: rule.definitionRevision, outcome: status.available ? 'hit' : 'unavailable',
          identityOutcome: status.available ? 'matched' : 'condition-unavailable', reason: status.reason })
      }
    },
    retain(ids: readonly string[], enabledRules?: ReadonlyMap<string, ReadonlySet<string>>) {
      const retained = new Set(ids)
      for (const id of sources.keys()) if (!retained.has(id)) releaseSource(id)
      for (const [id, allowed] of enabledRules ?? []) {
        const source = sources.get(id)
        if (!source) continue
        const rules = source.rules.filter(rule => allowed.has(rule.id))
        if (rules.length !== source.rules.length) replaceSource(id, undefined, rules, groupControls(rules))
      }
      flushHooks(ids)
      return releaseUnused()
    },
    withdraw,
    async dispose() {
      withdraw()
      await releaseUnused()
    },
  }
}
