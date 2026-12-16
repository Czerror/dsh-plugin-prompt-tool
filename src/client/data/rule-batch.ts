import type { ModuleSummary } from '../../shared/bridge-contract.ts'
import { deepEqual } from './dirty-state.ts'
import { canEditSubject } from './module-subject.ts'
import { canSubmitRules, type RulesDraft } from './rule-drafts.ts'

type BatchOwner = { moduleId: string; draft: RulesDraft }
export type RuleBatch = Map<string, Set<string>>

export function batchSize(targets: RuleBatch): number {
  let count = 0
  for (const keys of targets.values()) count += keys.size
  return count
}

export function includeRule(targets: RuleBatch, id: string, key: string): void {
  const keys = targets.get(id)
  if (keys) keys.add(key)
  else targets.set(id, new Set([key]))
}

export function planRuleBatch(
  owners: readonly BatchOwner[], visible: ReadonlyMap<string, ReadonlySet<string>>,
  modules: readonly ModuleSummary[], modulesEnabled: boolean,
) {
  const enable: RuleBatch = new Map(), disable: RuleBatch = new Map()
  type Group = { exclusive: boolean; active: number; additions: [string, string][]; peers?: string }
  const groups = new Map<string, Group>()
  const modulesById = new Map(modules.map(module => [module.id, module]))
  const drafts = new Map(owners.map(owner => [owner.moduleId, owner.draft]))
  const missingPeers = modules.some(module => module.enabled && (module.declares === undefined || module.declares.includes('rules'))
    && !drafts.get(module.id)?.loaded)
  const unavailable = new Set<string>()
  let skipped = 0
  for (const { moduleId, draft } of owners) {
    const module = modulesById.get(moduleId)
    const selected = visible.get(moduleId)
    const writable = canEditSubject({ modulesEnabled, moduleFacts: module?.facts })
      && canSubmitRules(draft) && !draft.error && !draft.publicationPending && !draft.activationPending
    const entries = new Map(draft.entries.map(entry => [entry.previousId, entry]))
    if (selected && (!writable || draft.entries.some(entry => entry.previousId === null && selected.has(entry.key)))) unavailable.add(moduleId)
    for (const rule of draft.saved) {
      const entry = entries.get(rule.id)
      const candidate = writable && entry && !entry.deleted && selected?.has(entry.key) && deepEqual(entry.value, rule)
      if (!candidate && entry && selected?.has(entry.key)) unavailable.add(moduleId)
      const enabled = rule.enabled !== false
      if (candidate && enabled) includeRule(disable, moduleId, entry.key)
      if (!rule.group) {
        if (candidate && !enabled) includeRule(enable, moduleId, entry.key)
        continue
      }
      const cross = rule.groupScope === 'cross-module'
      const shared = cross && module?.enabled
      const id = JSON.stringify([cross, shared ? null : moduleId, rule.group])
      let group = groups.get(id)
      if (!group) {
        group = { exclusive: false, active: 0, additions: [],
          peers: cross && !shared ? JSON.stringify([true, null, rule.group]) : undefined }
        groups.set(id, group)
      }
      if (rule.exclusive) group.exclusive = true
      if (enabled) group.active++
      if (candidate && !enabled) {
        if (cross && missingPeers) skipped++
        else group.additions.push([moduleId, entry.key])
      }
    }
  }
  for (const { exclusive, active, additions, peers } of groups.values()) {
    if (!additions.length) continue
    const shared = peers && groups.get(peers)
    const peerCount = shared ? shared.active + shared.additions.length : 0
    if ((exclusive || shared && shared.exclusive) && active + additions.length + peerCount > 1) skipped += additions.length
    else for (const [id, key] of additions) includeRule(enable, id, key)
  }
  return { enable, disable, skipped, unavailable: unavailable.size }
}
