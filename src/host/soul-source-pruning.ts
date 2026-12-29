import type { Binding, History } from './soul-binding.ts'

export function pruneUnusedSources(value: Binding, ledgerSourceIds: ReadonlySet<string>, conflicted: (source: History) => boolean): boolean {
  if (!value.histories?.length) return false
  const used = new Set(ledgerSourceIds)
  for (const row of value.records ?? []) used.add(row.sourceId)
  for (const row of value.publications ?? []) {
    for (const id of row.roots) used.add(id)
    for (const id of row.refs) used.add(id)
  }
  for (const row of value.learning ?? []) {
    used.add(row.sourceId)
    for (const item of row.evidence ?? []) used.add(item.id)
    for (const id of row.roots ?? []) used.add(id)
    for (const id of row.refs ?? []) used.add(id)
    for (const id of row.assessment?.counterRefs ?? []) used.add(id)
  }

  for (const source of value.histories) {
    if (used.has(source.id)) continue
    if (!source.automatic || source.revoked || conflicted(source)) used.add(source.id)
  }
  const removed = new Set<string>()
  for (const { id } of value.histories) if (!used.has(id)) removed.add(id)
  if (!removed.size) return false
  const keep = (id: string) => !removed.has(id)
  value.histories = value.histories.filter(row => keep(row.id))
  for (const row of value.participants ?? []) {
    row.grants = row.grants.filter(keep)
    if (row.evidenceGrants) row.evidenceGrants = row.evidenceGrants.filter(keep)
  }
  return true
}
