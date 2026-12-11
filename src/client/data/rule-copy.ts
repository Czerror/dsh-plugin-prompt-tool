import { isBranchNode } from '../../../engine/branch.mjs'
import type { RuleDefinition } from '../../shared/rules.ts'

export function availableRuleId(base: string, existing: Iterable<string>): string {
  const ids = new Set(Array.from(existing, id => id.toLowerCase()))
  let id = base
  for (let suffix = 2; ids.has(id.toLowerCase()); suffix++) id = `${base}-${suffix}`
  return id
}

function clearInjectionIds(nodes: unknown): void {
  if (!Array.isArray(nodes)) return
  for (const node of nodes) {
    if (isBranchNode(node)) {
      clearInjectionIds(node.then)
      clearInjectionIds(node.else)
      continue
    }
    const config: unknown = node?.kind === 'inject-text' ? node.config : undefined
    if (config !== null && typeof config === 'object' && !Array.isArray(config)) {
      delete (config as Record<string, unknown>).id
    }
  }
}

export function copyDisabledRule(rule: RuleDefinition, id: string): RuleDefinition {
  const copy = structuredClone(rule)
  copy.id = id
  copy.enabled = false
  clearInjectionIds(copy.then)
  clearInjectionIds(copy.else)
  return copy
}
