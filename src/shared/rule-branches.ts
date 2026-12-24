import type { CompiledRuleAction } from '../engine/compile/rule-definition.ts'

export function withBranchDependencies(actions: readonly CompiledRuleAction[]) {
  return <T extends CompiledRuleAction>(action: T) => {
    const dependent = new Set<string | undefined>()
    for (const candidate of actions) {
      if (action.branchPath.every((part, index) => candidate.branchPath[index] === part)) dependent.add(candidate.id)
    }
    return { action, dependent }
  }
}
