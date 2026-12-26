import { compareModuleConfigOrder, configIdentityKey, ruleOrderFields } from '../shared/module-config-order.ts'
import type { ModuleConfigIdentity, ModuleConfigMove, ModuleConfigOrderEntry, ModuleConfigOrderPatch } from '../shared/module-config-order.ts'
import { enabledModuleIds } from './config-store.ts'
import { ModuleConfigOrderError, orderRevision, readConfigOrder } from './module-config-order.ts'
import { placementRevision, snapshotIdentity, type RuleEditSession } from './module-edit-session.ts'
import { assertModuleDirectory } from './module-install.ts'
import { confirmWrittenSettings, namedDefinitionRevision, readNamedDefinition, readNamedModuleMeta, readNamedRuleBody, readNamedVariables } from './module-snapshot.ts'
import { ModuleWriteError, namedRulesDirectory, readNamedRuleBytes, revisionOf, withModuleLock, writeNamedRuleFile } from './module-write.ts'
import { reconcileNamedRuleDocument } from './module-yaml.ts'
import { RULES_SETTINGS_FILE } from './paths.ts'

const conflict = () => new ModuleConfigOrderError('模块版本已变化，请重新读取排序', true)

function orderMember(root: string, moduleId: string, session: RuleEditSession) {
  const dir = assertModuleDirectory(root, moduleId)
  const meta = readNamedModuleMeta(dir, true)
  const settings = meta.settings
  if (!settings) throw new ModuleConfigOrderError('系统模块只读')
  let current = session.current(dir, snapshotIdentity(dir, settings.textRevision))
  if (!current?.placement) {
    const snapshot = readNamedDefinition(meta, false)
    current = session.capture(snapshot, placementRevision(snapshot))
  }
  if (!current?.placement) throw conflict()
  return { moduleId, dir, settings, placement: current.placement, current }
}
type OrderMember = ReturnType<typeof orderMember>

function readEntry(members: Map<string, OrderMember>, { moduleId, configId }: ModuleConfigIdentity): ModuleConfigOrderEntry {
  const member = members.get(moduleId)
  const state = member?.settings.rules.get(configId)
  if (!member || !state) throw conflict()
  const body = readNamedRuleBody(namedRulesDirectory(member.dir), configId)
  if (body.textRevision !== member.current.members.get(configId)) throw conflict()
  return { moduleId, configId, sequence: state.order, name: body.content.name ?? configId,
    enabled: state.enabled !== false, ...ruleOrderFields(body.content) }
}

function moveEntries(members: Map<string, OrderMember>, move: ModuleConfigMove) {
  const source = readEntry(members, move[0])
  const target = readEntry(members, move[1])
  if (source.layer !== target.layer || source.position !== target.position) throw conflict()
  const direction = Math.sign(compareModuleConfigOrder(target, source))
  const sequence = target.sequence + direction
  const free = (order: number) => {
    if (!Number.isSafeInteger(order) || order < 0) return false
    for (const { settings } of members.values()) {
      for (const state of settings.rules.values()) if (state.order === order) return false
      if (Object.values(readConfigOrder(settings.module.configOrder)).includes(order)) return false
    }
    return true
  }
  if (free(sequence)) return [{ ...source, sequence }]
  if (source.sequence !== target.sequence) return [{ ...source, sequence: target.sequence }, { ...target, sequence: source.sequence }]
  const opposite = source.sequence - direction
  if (free(opposite)) return [{ ...target, sequence: opposite }]
  return undefined
}

function prepareOrderChange(member: OrderMember, moved: ModuleConfigOrderEntry[]) {
  const { dir, settings } = member
  const value = settings.value as { rules: Record<string, Record<string, unknown>> }
  const rules = { ...value.rules }
  for (const { moduleId, configId, sequence } of moved) {
    if (moduleId === member.moduleId) rules[configId] = { ...rules[configId], order: sequence }
  }
  const { text, doc, value: next } = reconcileNamedRuleDocument(settings, { ...value, rules })
  return { member, text, variables: readNamedVariables(dir), yaml: { doc, value: next, textRevision: revisionOf(text) } }
}

function commitMove(members: Map<string, OrderMember>, moved: ModuleConfigOrderEntry[], session: RuleEditSession) {
  const ids = new Set(moved.map(entry => entry.moduleId))
  const plans = [...ids].map(id => prepareOrderChange(members.get(id)!, moved))
  const written: Array<{ dir: string; original: string; identity: string; revision: string }> = []
  const changes: ModuleConfigOrderPatch['changes'] = []
  try {
    for (const { member, text, variables, yaml } of plans) {
      const { moduleId, dir, current } = member
      if (snapshotIdentity(dir, member.settings.textRevision) !== current.identity) throw conflict()
      const original = readNamedRuleBytes(namedRulesDirectory(dir), RULES_SETTINGS_FILE)
      if (revisionOf(original) !== member.settings.textRevision) throw conflict()
      writeNamedRuleFile(dir, RULES_SETTINGS_FILE, text)
      written.push({ dir, original: original.toString('utf8'), identity: current.identity, revision: yaml.textRevision })
      const settings = confirmWrittenSettings(dir, yaml)
      const definitionRevision = namedDefinitionRevision(settings, variables, id => current.members.get(id)!)
      changes.push({ moduleId, previousDefinitionRevision: current.revision, definitionRevision, settingsRevision: settings.revision })
      member.settings = settings
      member.current = { ...current, revision: definitionRevision, identity: snapshotIdentity(dir, settings.textRevision) }
    }
  } catch (error) {
    const failures: unknown[] = []
    for (const { dir, identity, revision, original } of written.reverse()) {
      try {
        if (snapshotIdentity(dir, revisionOf(original)) !== identity) throw conflict()
        if (revisionOf(readNamedRuleBytes(namedRulesDirectory(dir), RULES_SETTINGS_FILE)) !== revision) throw conflict()
        writeNamedRuleFile(dir, RULES_SETTINGS_FILE, original)
      } catch (restoreError) { failures.push(restoreError) }
    }
    if (failures.length) throw new AggregateError([error, ...failures], '排序恢复失败，未覆盖其他修改', { cause: error })
    throw error
  }
  for (const { member } of plans) session.remember(member.dir, member.current)
  return changes
}

export function moveModuleConfig(root: string, expected: string, move: ModuleConfigMove, session: RuleEditSession): ModuleConfigOrderPatch | undefined {
  if (configIdentityKey(move[0]) === configIdentityKey(move[1])) throw new ModuleConfigOrderError('移动目标与当前规则相同')
  const locks = [...new Set(move.map(entry => entry.moduleId))].sort()
  const active = enabledModuleIds(root)
  for (const id of locks) {
    if (!active.includes(id)) throw conflict()
    assertModuleDirectory(root, id)
  }
  const run = (index: number): ModuleConfigOrderPatch | undefined => {
    const id = locks[index]
    if (id !== undefined) return withModuleLock(root, id, () => run(index + 1))
    const enabled = [...new Set(enabledModuleIds(root))].sort()
    if (locks.some(id => !enabled.includes(id))) throw conflict()
    const members = new Map(enabled.map(id => [id, orderMember(root, id, session)]))
    const version = () => orderRevision([...members.values()].map(({ moduleId, settings, placement }) =>
      ({ moduleId, settings: settings.revision, placement })))
    if (version() !== expected) throw conflict()
    const moved = moveEntries(members, move)
    if (!moved) return undefined
    const changes = commitMove(members, moved, session)
    return { revision: version(), moved, changes }
  }
  try { return run(0) } catch (error) {
    if (error instanceof ModuleWriteError && error.status === 409) throw conflict()
    throw error
  }
}
