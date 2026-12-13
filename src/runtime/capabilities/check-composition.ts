import type { Agent } from '@deepseek-ai/dsh-agent'
import { pluginKind, pluginOwner } from '../../../engine/source-kind.mjs'
import { identityOf } from '../../../engine/delivery.mjs'
import { isDelegated } from '../../../engine/shared.mjs'
import { actionAudiences, completeRuleSections, type CompiledRule, type RuleAudience } from '../../../engine/rule-spec.mjs'
import type { PreparedAssembly } from './prepare-module.ts'
import { planRegistrations } from './plan-registrations.ts'

function ruleKeyOf(config: Record<string, unknown>): string {
  return `${String(config.ruleId)}\u0000${String(config.ruleActionIndex)}`
}

export interface DuplicateIdentity { channel: 'plugin' | 'kind'; identity: string; suspectedCopy: boolean; moduleIds: string[] }

function completeSectionsOf(prepared: PreparedAssembly[], audience: RuleAudience): string[] {
  return prepared.flatMap(item => completeRuleSections(item.rules, audience).map((id: string) => `${item.moduleId}/${id}`))
}

function hasSectionAppend(rules: readonly unknown[], audience: RuleAudience): boolean {
  return rules.some((rule) => {
    const candidate = rule as {
      enabled?: boolean
      actions?: Array<{ id: string; kind?: string; target?: { sections?: { append?: unknown } } }>
    }
    if (candidate.enabled === false) return false
    return (candidate.actions ?? []).some(action => action.kind === 'assembly'
      && Array.isArray(action.target?.sections?.append) && action.target.sections.append.length > 0
      && actionAudiences(candidate, action.id).has(audience))
  })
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

function dedupeConfigsOf(prepared: PreparedAssembly[]): Array<{ moduleId: string; config: Record<string, unknown> }> {
  const found: Array<{ moduleId: string; config: Record<string, unknown> }> = []
  for (const item of prepared) {
    for (const rule of item.rules) {
      if (rule.enabled === false) continue
      for (const action of rule.actions) {
        if (action.kind !== 'inject-text') continue
        const config = action.compiledConfig
        if (config === undefined || (config.dedupe !== 'session' && config.dedupe !== 'batch')) continue
        found.push({ moduleId: item.moduleId, config })
      }
    }
  }
  return found
}

export function duplicateDedupeIdentities(prepared: PreparedAssembly[]): DuplicateIdentity[] {
  const declarations = dedupeConfigsOf(prepared).flatMap(({ moduleId, config }) => {
    const pluginIdentity = identityOf(config)
    const declaredKind = pluginOwner(config.sourceKind) !== String(config.id) ? config.sourceKind : undefined
    return [
      { key: pluginKind(pluginIdentity), channel: 'plugin' as const, identity: pluginIdentity, copyKey: ruleKeyOf(config), moduleId },
      ...(typeof declaredKind === 'string' && declaredKind.length > 0 ? [{ key: `kind:${declaredKind}`, channel: 'kind' as const, identity: declaredKind, copyKey: ruleKeyOf(config), moduleId }] : []),
    ]
  })
  const byKey = new Map<string, { channel: 'plugin' | 'kind'; identity: string; copyKeys: Set<string>; moduleIds: Set<string> }>()
  for (const { key, channel, identity, copyKey, moduleId } of declarations) {
    const entry = byKey.get(key) ?? { channel, identity, copyKeys: new Set<string>(), moduleIds: new Set<string>() }
    entry.copyKeys.add(copyKey)
    entry.moduleIds.add(moduleId)
    byKey.set(key, entry)
  }
  return [...byKey.values()].filter((entry) => entry.moduleIds.size > 1)
    .map((entry) => ({ channel: entry.channel, identity: entry.identity, suspectedCopy: entry.copyKeys.size === 1, moduleIds: [...entry.moduleIds].sort() }))
}

export function validatePrepared(agent: Agent, prepared: PreparedAssembly[]): void {
  planRegistrations(prepared)
  validateCrossModuleGroups(prepared)
  const sections = { main: completeSectionsOf(prepared, 'main'), subagent: completeSectionsOf(prepared, 'subagent') }
  for (const [audience, complete] of Object.entries(sections)) {
    if (complete.length > 1) throw new Error(`${audience} 有多个生效 complete 段：${complete.join('、')}`)
  }
  const appendModules = {
    main: prepared.filter(item => hasSectionAppend(item.rules, 'main')).map(item => item.moduleId),
    subagent: prepared.filter(item => hasSectionAppend(item.rules, 'subagent')).map(item => item.moduleId),
  }
  const audience = isDelegated(agent.session) ? 'subagent' : 'main'
  if (appendModules[audience].length > 0 && sections[audience].length > 0) {
    throw new Error(`Agent ${agent.id} 的 ${audience} 同时声明了 sections.append（${appendModules[audience].join('、')}）与 complete；请在同一受众二选一`)
  }
}
