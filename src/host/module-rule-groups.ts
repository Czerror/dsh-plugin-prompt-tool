import { accessSync, constants, existsSync } from 'node:fs'
import { join } from 'node:path'
import { failureReason, rulesConflict, ModuleWriteError } from './module-write.ts'
import { readNamedModuleMeta } from './module-snapshot.ts'
import { parseResourceRefs, type ResourceRef } from '../shared/resource-refs.ts'
import { validateRuleGroups, type RuleDefinition } from '../engine/rule-spec.ts'
import { assertModuleId, assertNoModuleLinks } from './module-install.ts'
import { RULES_DIR, RULES_SETTINGS_FILE } from './paths.ts'

type GroupRule = Pick<RuleDefinition, 'id' | 'group' | 'groupScope' | 'enabled' | 'exclusive'>
type GroupSource = { source: Record<string, unknown>; rules: readonly GroupRule[] }

function readGroups(root: string, id: string): GroupSource | undefined {
  const directory = join(root, id)
  if (!existsSync(join(directory, RULES_DIR, RULES_SETTINGS_FILE))) return
  try {
    const { source, settings } = readNamedModuleMeta(directory, true)
    if (settings) return { source, rules: Array.from(settings.rules, ([id, state]) => ({ id, ...state })) }
  } catch { return }
}

function isCrossModuleRule(rule: GroupRule): rule is GroupRule & { group: string } {
  return rule.groupScope === 'cross-module' && typeof rule.group === 'string' && rule.group.trim() !== ''
}

export function assertCrossModuleParticipantPaths(moduleRoot: string, moduleIds: readonly string[]): void {
  for (const moduleId of moduleIds) {
    try { assertModuleId(moduleId) } catch (error) { throw new ModuleWriteError(String((error as Error).message ?? error), 403, 'module-readonly') }
    try {
      assertNoModuleLinks(join(moduleRoot, moduleId))
      assertNoModuleLinks(join(moduleRoot, moduleId, RULES_DIR, RULES_SETTINGS_FILE))
    } catch {
      throw new ModuleWriteError(`跨模块互斥成员 ${moduleId} 路径非法`, 403, 'module-readonly')
    }
  }
}

export function assertCrossModuleGroups(
  moduleRoot: string,
  moduleIds: readonly string[],
  overrides?: ReadonlyMap<string, GroupSource>,
  additional: readonly ResourceRef[] = [],
): void {
  assertCrossModuleParticipantPaths(moduleRoot, moduleIds)
  const active = new Map<string, readonly GroupRule[]>()
  const refs = [...additional]
  for (const id of moduleIds) {
    const module = overrides?.get(id) ?? readGroups(moduleRoot, id)
    if (!module) continue
    active.set(id, module.rules)
    if (module.source.resourceRefs) refs.push(...parseResourceRefs(module.source.resourceRefs))
  }
  const selected = refs.flatMap(ref => ref.kind === 'rule' && ref.enabled !== false ? [ref] : [])
  for (const [id, requests] of Map.groupBy(selected, ref => ref.moduleId)) {
    const direct = active.get(id)
    const rules = direct ?? overrides?.get(id)?.rules ?? readGroups(moduleRoot, id)?.rules
    if (!rules) continue
    const ids = new Set(requests.map(ref => ref.ruleId))
    const projected = rules.flatMap(rule => ids.has(rule.id) ? [{ ...rule, enabled: true }] : direct ? [rule] : [])
    try { validateRuleGroups(projected) }
    catch (error) { throw rulesConflict(`模块 ${id} 的互斥规则不能同时启用。${failureReason(error)}`) }
    active.set(id, projected)
  }
  const groups = new Map<string, GroupRule[]>()
  for (const [moduleId, rules] of active) {
    const directory = join(moduleRoot, moduleId)
    const settings = join(directory, RULES_DIR, RULES_SETTINGS_FILE)
    const participants = rules.filter(isCrossModuleRule)
    if (!participants.length) continue
    try {
      accessSync(directory, constants.W_OK)
      accessSync(settings, constants.W_OK)
    } catch {
      throw new ModuleWriteError(`跨模块互斥成员 ${moduleId} 不可写或路径非法`, 403, 'module-readonly')
    }
    for (const rule of participants) {
      const members = groups.get(rule.group) ?? []
      members.push(rule)
      groups.set(rule.group, members)
    }
  }
  for (const [name, members] of groups) {
    if (members.some(rule => rule.exclusive === true) && members.filter(rule => rule.enabled !== false).length > 1) {
      throw rulesConflict(`跨模块互斥组 ${JSON.stringify(name)} 有多个启用规则，请显式选择后保存`)
    }
  }
}
