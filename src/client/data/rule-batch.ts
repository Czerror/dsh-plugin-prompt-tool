import type { ModuleSummary } from '../../shared/bridge-contract.ts'
import { deepEqual } from './dirty-state.ts'
import { canSubmitRules, type RulesDraft } from './rule-drafts.ts'
import type { ModuleRuleEditor } from './use-rule-editor.ts'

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
  modules: readonly ModuleSummary[],
) {
  const enable: RuleBatch = new Map(), disable: RuleBatch = new Map()
  type Group = { exclusive: boolean; active: number; additions: [string, string][]; peers?: string }
  const groups = new Map<string, Group>()
  const modulesById = new Map(modules.map(module => [module.id, module]))
  const loadedIds = new Set(owners.filter(owner => owner.draft.loaded).map(owner => owner.moduleId))
  const missingPeers = modules.some(module => module.enabled && module.declares?.includes('rules') !== false && !loadedIds.has(module.id))
  let skipped = 0, unavailable = 0
  for (const { moduleId, draft } of owners) {
    const module = modulesById.get(moduleId)
    const selected = visible.get(moduleId)
    const writable = module?.facts?.editable === true
      && !draft.error && !draft.publicationPending && !draft.activationPending
    const entries = new Map(draft.entries.map(entry => [entry.previousId, entry]))
    let available = 0
    for (const rule of draft.saved) {
      const entry = entries.get(rule.id)
      const candidate = writable && entry && selected?.has(entry.key) && canSubmitRules(draft, entry.key) && deepEqual(entry.value, rule)
      if (candidate) available++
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
    if (selected && available < selected.size) unavailable++
  }
  for (const { exclusive, active, additions, peers } of groups.values()) {
    if (!additions.length) continue
    const shared = peers && groups.get(peers)
    const peerCount = shared ? shared.active + shared.additions.length : 0
    if ((exclusive || shared && shared.exclusive) && active + additions.length + peerCount > 1) skipped += additions.length
    else for (const [id, key] of additions) includeRule(enable, id, key)
  }
  return { enable, disable, skipped, unavailable }
}

export type BatchReceipt = {
  enabled: boolean
  total: number
  members: Map<string, { keys: Set<string> } | { publishing: number }>
}

export function submitRuleBatch(
  owners: readonly ModuleRuleEditor[], plan: ReturnType<typeof planRuleBatch>, action: 'enable' | 'disable',
): BatchReceipt {
  const targets = plan[action]
  const enabled = action === 'enable'
  const members: BatchReceipt['members'] = new Map()
  for (const { moduleId, editor } of owners) {
    const keys = targets.get(moduleId)
    if (!keys) continue
    members.set(moduleId, { keys })
    editor.setEnabled(keys, enabled)
    void editor.submit({ target: keys })
  }
  return { enabled, members, total: batchSize(targets) }
}

export function ruleBatchProgress(receipt: BatchReceipt, owners: readonly BatchOwner[]) {
  let remaining: BatchReceipt['members'] | undefined
  let unsaved = 0, unknown = 0, pending = 0, busy = false, failed = false
  for (const { draft, moduleId } of owners) {
    const member = receipt.members.get(moduleId)
    if (!member) continue
    if ('publishing' in member) {
      if (draft.publicationPending) pending += member.publishing
      else (remaining ??= new Map(receipt.members)).delete(moduleId)
      continue
    }
    const { keys } = member
    if (draft.saving?.target === keys) { busy = true; continue }
    if (draft.pending?.target === keys) { unknown += keys.size; continue }
    const matches = new Set(draft.saved.filter(rule => (rule.enabled !== false) === receipt.enabled).map(rule => rule.id))
    let missing = keys.size
    for (const entry of draft.entries) {
      if (keys.has(entry.key) && entry.previousId !== null && matches.has(entry.previousId)) missing--
    }
    unsaved += missing
    if (draft.publicationPending) pending += keys.size - missing
    if (missing) {
      if (draft.retrySave?.target === keys || draft.remote) failed = true
    } else {
      remaining ??= new Map(receipt.members)
      if (draft.publicationPending) remaining.set(moduleId, { publishing: keys.size })
      else remaining.delete(moduleId)
    }
  }
  const saved = receipt.total - unsaved - unknown
  const clean = !busy && !unknown && !pending && !failed
  return { saved, unsaved, pending, unknown, busy, clean, remaining: remaining ?? receipt.members }
}
