import { accessSync, constants, existsSync } from 'node:fs'
import { join } from 'node:path'
import { rulesConflict, ModuleWriteError } from './module-write.ts'
import { readNamedDefinition, readNamedModuleMeta, type ModuleDefinitionSnapshot } from './module-snapshot.ts'
import { assertModuleId, assertNoModuleLinks } from './module-install.ts'
import { RULES_DIR, RULES_SETTINGS_FILE } from './paths.ts'

interface GroupRule { group?: string; groupScope?: string; enabled?: boolean; exclusive?: boolean }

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
  overrides?: ReadonlyMap<string, readonly GroupRule[]>,
): Map<string, ModuleDefinitionSnapshot> {
  assertCrossModuleParticipantPaths(moduleRoot, moduleIds)
  const checked = new Map<string, ModuleDefinitionSnapshot>()
  const groups = new Map<string, GroupRule[]>()
  for (const moduleId of moduleIds) {
    const directory = join(moduleRoot, moduleId)
    const settings = join(directory, RULES_DIR, RULES_SETTINGS_FILE)
    if (!existsSync(settings)) continue
    let rules = overrides?.get(moduleId)
    if (rules === undefined) {
      try {
        const meta = readNamedModuleMeta(directory, true)
        if (meta.settings && !Array.from(meta.settings.rules.values()).some(isCrossModuleRule)) continue
        const snapshot = readNamedDefinition(meta, false)
        checked.set(moduleId, snapshot)
        rules = snapshot.rules
      } catch { continue }
    }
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
  return checked
}
