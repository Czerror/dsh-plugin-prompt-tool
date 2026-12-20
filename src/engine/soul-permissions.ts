import type { Agent } from '@deepseek-ai/dsh-agent'
import type { BoundEntry } from './runtime/bind-rule.ts'
import { actionMatches, ruleFrame } from './conditions/evaluation.ts'

const access = ['none', 'delegated', 'global'] as const
const learning = ['deny', 'candidate', 'allow'] as const
const switches = ['overview', 'append', 'revise', 'consolidate', 'assist', 'autoAssist'] as const
export const permissionFields = [...switches, 'memory', 'evidence', 'learn'] as const

type Permissions = Record<typeof switches[number], boolean> & {
  memory: typeof access[number]
  evidence: typeof access[number]
  learn: typeof learning[number]
}

export function validateSoulPermissions(action: Record<string, unknown>) {
  if (!permissionFields.some(key => action[key] !== undefined)) throw new TypeError('Soul 权限至少选择一项')
  for (const key of permissionFields) {
    const value = action[key]
    if (value === undefined) continue
    const choices: readonly unknown[] = key === 'learn' ? learning : key === 'memory' || key === 'evidence' ? access : [true, false]
    if (!choices.includes(value)) throw new TypeError('非法 Soul 权限：' + key)
  }
}

const policies = new WeakMap<Agent['session'], Map<string, Set<BoundEntry>>>()
const evaluating = new WeakSet<Set<BoundEntry>>()
export function bindSoulPermissions(agent: Agent, entry: BoundEntry) {
  let modules = policies.get(agent.session)
  if (!modules) policies.set(agent.session, modules = new Map())
  let rules = modules.get(entry.sourceModuleId)
  if (!rules) modules.set(entry.sourceModuleId, rules = new Set())
  rules.add(entry)
  return () => {
    rules.delete(entry)
    if (!rules.size) modules.delete(entry.sourceModuleId)
    if (!modules.size) policies.delete(agent.session)
  }
}

export function soulPermissions(agent: Agent, moduleId: string): Permissions {
  const header = agent.session.header
  const main = header?.origin !== 'subagent' && !header?.delegationDepth
  const result: Permissions = {
    overview: true, memory: main ? 'global' : 'delegated', evidence: main ? 'global' : 'delegated',
    append: main, revise: main, consolidate: main, assist: main, autoAssist: main, learn: main ? 'allow' : 'deny',
  }
  const rules = policies.get(agent.session)?.get(moduleId)
  if (!rules || evaluating.has(rules)) return result
  evaluating.add(rules)
  try {
    const frame = ruleFrame('system-prompt/assemble', [{}, { agent }], undefined, agent.ctx)
    const overrides: Partial<Permissions> = {}
    for (const entry of rules) {
      if (!actionMatches(entry, frame)) continue
      const values = entry.action as Partial<Permissions>
      for (const key of switches) {
        if (values[key] !== undefined) overrides[key] = values[key] && overrides[key] !== false
      }
      for (const key of ['memory', 'evidence'] as const) {
        const level = values[key]
        if (level && access.indexOf(level) <= access.indexOf(overrides[key] ?? 'global')) overrides[key] = level
      }
      if (values.learn && learning.indexOf(values.learn) <= learning.indexOf(overrides.learn ?? 'allow')) overrides.learn = values.learn
    }
    return { ...result, ...overrides }
  } finally { evaluating.delete(rules) }
}
