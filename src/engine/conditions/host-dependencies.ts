import type { Rule, RuleFrame, Entry } from './evaluation.ts'

export interface HostDependency {
  key: string
  skip(frame: RuleFrame): boolean | undefined
  available(entry: Entry, frame: RuleFrame): boolean | undefined
  reportUnavailable?: boolean
}

export function bindHostDependency(rule: Rule, slot: string, dependency: HostDependency) {
  rule.hostDependencies ??= new Map()
  const dependencies = rule.hostDependencies.get(slot) ?? []
  rule.hostDependencies.set(slot, [...dependencies.filter(item => item.key !== dependency.key), dependency])
}

export function hostDependenciesAvailable(entry: Entry, frame: RuleFrame, slot: string, unavailable: () => void) {
  for (const dependency of entry.rule?.hostDependencies?.get(slot) ?? []) {
    if (dependency.skip(frame) || dependency.available(entry, frame) !== false) continue
    if (dependency.reportUnavailable) unavailable()
    return false
  }
  return true
}
