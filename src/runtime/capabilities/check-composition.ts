import type { Agent } from '@deepseek-ai/dsh-agent'
import { isDelegated } from '../../engine/shared.ts'
import { completeRuleSections, hasSectionAppend, type CompiledRule, type RuleAudience } from '../../engine/rule-spec.ts'
import type { PreparedAssembly } from './prepare-module.ts'
import { planRegistrations } from './plan-registrations.ts'

function completeSectionsOf(prepared: PreparedAssembly[], audience: RuleAudience): string[] {
  return prepared.flatMap(item => completeRuleSections(item.rules, audience).map((id: string) => `${item.moduleId}/${id}`))
}

export function validateCrossModuleGroups(prepared: PreparedAssembly[]): void {
  const groups = new Map<string, Array<{ moduleId: string; rule: CompiledRule }>>()
  for (const source of prepared) for (const rule of source.rules) {
    if (typeof rule.group !== 'string' || rule.group.trim().length === 0 || rule.groupScope !== 'cross-module') continue
    const members = groups.get(rule.group) ?? []
    members.push({ moduleId: source.moduleId, rule })
    groups.set(rule.group, members)
  }
  for (const [name, members] of groups) {
    if (!members.some(member => member.rule.exclusive === true)) continue
    const enabled = members.filter(member => member.rule.enabled !== false)
    if (enabled.length > 1) throw new Error(`跨模块互斥组 ${JSON.stringify(name)} 有多个生效规则：${enabled.map(member => `${member.moduleId}/${member.rule.id ?? ''}`).join('、')}`)
  }
}

export function validatePrepared(agent: Agent, prepared: PreparedAssembly[]) {
  const registrations = planRegistrations(prepared)
  validateCrossModuleGroups(prepared)
  const audience = isDelegated(agent.session) ? 'subagent' : 'main'
  const complete = completeSectionsOf(prepared, audience)
  if (complete.length > 1) throw new Error(`${audience} 有多个生效 complete 段：${complete.join('、')}`)
  if (complete.length) {
    const appendModules = prepared.filter(item => hasSectionAppend(item.rules, audience)).map(item => item.moduleId)
    if (appendModules.length) {
      throw new Error(`Agent ${agent.id} 的 ${audience} 同时声明了 sections.append（${appendModules.join('、')}）与 complete。请在同一受众二选一`)
    }
  }
  return { prepared, registrations }
}

export type AgentPlan = ReturnType<typeof validatePrepared>
