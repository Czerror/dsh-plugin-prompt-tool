import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { RuleDefinition, RuleEdit, RuleRevisions } from '../shared/rules.ts'
import { assertRuleFileId, nextModuleConfigSequence, ruleWithSettings } from './module-projection.ts'
import { loadModuleDefinition, prepareModuleChanges, type ModuleDefinitionSnapshot } from './module-slices.ts'
import { readWorkbenchDefinitions } from './module-snapshot.ts'
import { tryEditModuleRuleContent } from './module-rule-content.ts'
import type { RuleEditSession } from './module-edit-session.ts'
import { record, rulesConflict, ModuleWriteError } from './module-write.ts'
import { reservedConfigSequences } from './module-config-order.ts'
import { enabledModuleIds } from './config-store.ts'
import { assertEditableComposition } from './module-composition.ts'
import { assertCrossModuleGroups, assertCrossModuleParticipantPaths } from './module-rule-groups.ts'

export interface ModuleRulesSnapshot { definitionRevision: string; rules: RuleDefinition[]; revisions: RuleRevisions }
function publicSnapshot(snapshot: ModuleDefinitionSnapshot, session?: RuleEditSession, rules = snapshot.rules): ModuleRulesSnapshot {
  session?.capture(snapshot)
  return { definitionRevision: snapshot.revision, rules: structuredClone(rules), revisions: structuredClone(snapshot.revisions) }
}
export function readModuleRules(directory: string, session?: RuleEditSession): ModuleRulesSnapshot {
  return publicSnapshot(loadModuleDefinition(directory), session)
}

export async function readWorkbenchRules(directory: string, session: RuleEditSession): Promise<ModuleRulesSnapshot> {
  const [snapshot] = await readWorkbenchDefinitions([directory])
  return publicSnapshot(snapshot!, session)
}

export interface ModuleRuleEditRequest {
  expectedRevisions: Partial<RuleRevisions>
  expectedRulesAbsent?: true
  edits?: RuleEdit[]
  activateRuleId?: string
  validateOnly?: boolean
}

interface ModuleRuleCreateRequest {
  rule: RuleDefinition
  expectedRulesAbsent?: true
}

export function createModuleRule(directory: string, request: ModuleRuleCreateRequest, session?: RuleEditSession): { snapshot: ModuleRulesSnapshot; createdRuleId: string } {
  if (!record(request) || Object.keys(request).some(key => !['rule', 'expectedRulesAbsent'].includes(key))
    || !record(request.rule) || (request.expectedRulesAbsent !== undefined && request.expectedRulesAbsent !== true)) {
    throw new ModuleWriteError('规则创建载荷不合法')
  }
  assertRuleFileId(request.rule.id)
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = loadModuleDefinition(directory)
    if (request.expectedRulesAbsent === true && Object.hasOwn(current.source, 'rules')) {
      throw rulesConflict('目标模块已声明 rules，请重新读取后保存')
    }
    if (request.expectedRulesAbsent !== true && !Object.hasOwn(current.source, 'rules')) {
      throw rulesConflict('目标模块尚未声明 rules，请重新确认后创建')
    }
    const base = request.rule.id
    const used = new Set(current.rules.map(rule => rule.id.toLowerCase()))
    let id = base
    for (let suffix = 2; used.has(id.toLowerCase()); suffix++) id = `${base}-${suffix}`
    try {
      const snapshot = editModuleRules(current.dir, {
        expectedRevisions: current.revisions,
        ...(request.expectedRulesAbsent === true ? { expectedRulesAbsent: true } : {}),
        edits: [{ previousId: null, rule: { ...structuredClone(request.rule), id } }],
      }, session)
      return { snapshot, createdRuleId: id }
    } catch (error) {
      if (error instanceof ModuleWriteError && error.persisted) error.createdRuleId = id
      if (!(error instanceof ModuleWriteError) || error.code !== 'rules-conflict' || request.expectedRulesAbsent === true || attempt === 2) throw error
    }
  }
  throw rulesConflict('规则创建冲突，请重试')
}

export function editModuleRuleContent(directory: string, edit: RuleEdit, expected: Partial<RuleRevisions>,
  session?: RuleEditSession, baseDefinitionRevision?: string) {
  const fast = tryEditModuleRuleContent(directory, edit, expected, session, baseDefinitionRevision)
  if (fast) return fast
  const saved = editModuleRules(directory, { expectedRevisions: expected, edits: [edit] }, session)
  const rule = saved.rules.find(item => item.id === edit.previousId)
  if (!rule) throw rulesConflict('目标规则已不存在')
  return { rule, ruleRevision: saved.revisions.rules[rule.id]!, definitionRevision: saved.definitionRevision,
    settingsRevision: saved.revisions.settings, variablesRevision: saved.revisions.variables, deferUntilRequest: false }
}

export function editModuleRules(directory: string, request: ModuleRuleEditRequest, session?: RuleEditSession): ModuleRulesSnapshot {
  const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value)
  if (!record(request) || !record(request.expectedRevisions)
    || Object.keys(request).some(key => !['expectedRevisions', 'expectedRulesAbsent', 'edits', 'activateRuleId', 'validateOnly'].includes(key))
    || (request.expectedRulesAbsent !== undefined && request.expectedRulesAbsent !== true)
    || (request.validateOnly !== undefined && typeof request.validateOnly !== 'boolean')
    || (request.edits !== undefined && !Array.isArray(request.edits))
    || (request.activateRuleId !== undefined && (typeof request.activateRuleId !== 'string' || request.activateRuleId.length === 0))) throw new ModuleWriteError('规则事务字段或版本格式不合法')
  if (Object.keys(request.expectedRevisions).some(key => !['rules', 'settings', 'variables'].includes(key))
    || (request.expectedRevisions.rules !== undefined && (!record(request.expectedRevisions.rules) || Object.values(request.expectedRevisions.rules).some(value => !hash(value))))
    || (request.expectedRevisions.settings !== undefined && !hash(request.expectedRevisions.settings))
    || (request.expectedRevisions.variables !== undefined && !hash(request.expectedRevisions.variables))) throw new ModuleWriteError('规则版本对象不合法')
  if (request.expectedRulesAbsent === true && (request.validateOnly === true || request.activateRuleId !== undefined
    || !Array.isArray(request.edits) || request.edits.length === 0
    || request.edits.some(edit => !record(edit) || edit.previousId !== null || edit.rule === null))) {
    throw new ModuleWriteError('规则首写只允许新增规则编辑')
  }
  const snapshot = loadModuleDefinition(directory)
  if (request.expectedRulesAbsent === true && Object.hasOwn(snapshot.source, 'rules')) {
    throw rulesConflict('目标模块已声明 rules，请重新读取后保存')
  }
  const expectedRevisions = request.expectedRevisions
  const checkSettings = () => { if (expectedRevisions.settings !== snapshot.revisions.settings) throw rulesConflict('规则状态已变化，请重新读取') }
  const checkRule = (id: string) => { if (expectedRevisions.rules?.[id] !== snapshot.revisions.rules[id]) throw rulesConflict(`规则 ${id} 正文已变化，请重新读取`) }
  assertEditableComposition(snapshot.source)
  const previous = (snapshot.source.rules ?? []) as RuleDefinition[]
  const rules = request.activateRuleId === undefined ? [...previous] : structuredClone(previous)
  if (snapshot.source.configOrder !== undefined && !record(snapshot.source.configOrder)) throw new ModuleWriteError('configOrder 必须是对象')
  const orderBefore = snapshot.source.configOrder ?? {}
  const changesOrder = request.edits?.some(edit => edit?.previousId !== edit?.rule?.id)
  const order = { ...orderBefore, ...(changesOrder ? snapshot.configOrder : {}) }
  const touched = new Set<string>()
  const renamed = new Map<string, string>()
  for (const edit of request.edits ?? []) {
    if (!record(edit) || Object.keys(edit).some(key => !['previousId', 'rule', 'settingsChanged'].includes(key))
      || (edit.settingsChanged !== undefined && typeof edit.settingsChanged !== 'boolean')
      || (edit.previousId !== null && (typeof edit.previousId !== 'string' || edit.previousId.length === 0))
      || (edit.rule !== null && !record(edit.rule)) || (edit.previousId === null && edit.rule === null)) throw new ModuleWriteError('规则修改项不合法')
    if (edit.previousId !== null && touched.has(edit.previousId)) throw new ModuleWriteError('同一规则不能在一次事务中重复修改')
    const index = edit.previousId === null ? -1 : rules.findIndex(rule => rule.id === edit.previousId)
    if (edit.previousId !== null && index < 0) throw rulesConflict(`规则 ${edit.previousId} 已不存在`)
    if (edit.previousId !== null) { assertRuleFileId(edit.previousId); checkRule(edit.previousId); touched.add(edit.previousId) }
    if (edit.previousId === null || edit.rule === null || edit.previousId !== edit.rule.id || edit.settingsChanged === true) checkSettings()
    if (edit.rule === null) { rules.splice(index, 1); delete order[edit.previousId!]; continue }
    assertRuleFileId(edit.rule.id)
    const submitted = structuredClone(edit.rule) as unknown as RuleDefinition
    const replacement = index >= 0 && edit.settingsChanged !== true ? ruleWithSettings(submitted, rules[index]!) : submitted
    if (rules.some((rule, at) => at !== index && rule.id === replacement.id)) throw new ModuleWriteError(`重复规则标识：${replacement.id}`)
    if (index < 0) rules.push(replacement)
    else {
      rules[index] = replacement
      if (edit.previousId !== edit.rule.id) renamed.set(edit.rule.id, edit.previousId!)
      if (edit.previousId !== edit.rule.id && Object.hasOwn(order, edit.previousId!)) {
        order[edit.rule.id] = order[edit.previousId!]; delete order[edit.previousId!]
      }
    }
  }
  if (request.activateRuleId !== undefined) {
    checkSettings()
    const target = rules.find(rule => rule.id === request.activateRuleId)
    if (target === undefined) throw new ModuleWriteError('要启用的规则不存在')
    target.enabled = true
    if (typeof target.group === 'string' && target.group.trim().length > 0) {
      const peers = rules.filter(rule => rule.group === target.group && (rule.groupScope ?? 'module') === (target.groupScope ?? 'module'))
      if (peers.some(rule => rule.exclusive === true)) for (const peer of peers) if (peer !== target) peer.enabled = false
    }
  }
  let tail: number | undefined
  for (const rule of rules) {
    if (!changesOrder || Object.hasOwn(order, rule.id)) continue
    if (tail === undefined) {
      const reserved = reservedConfigSequences(dirname(snapshot.dir), basename(snapshot.dir))
      const current = Object.fromEntries(Object.entries(order).map(([id, value]) => [id, Number(value)]))
      tail = nextModuleConfigSequence(current, reserved)
    }
    order[rule.id] = tail
    tail += 10
  }
  if (request.activateRuleId === undefined && isDeepStrictEqual(previous, rules) && isDeepStrictEqual(orderBefore, order)) {
    return publicSnapshot(snapshot, session)
  }
  const expected: Record<string, unknown> = { ...snapshot.source, rules }
  if (Object.keys(order).length) expected.configOrder = order
  else if (Object.keys(orderBefore).length) delete expected.configOrder
  const root = dirname(snapshot.dir), moduleId = basename(snapshot.dir)
  const active = enabledModuleIds(root)
  const overrides = new Map([[moduleId, { source: snapshot.source, rules }]])
  const crossCandidates: Array<{ snapshot: ModuleDefinitionSnapshot; commit: () => ModuleDefinitionSnapshot }> = []
  if (request.activateRuleId !== undefined) {
    const target = rules.find(rule => rule.id === request.activateRuleId)
    if (target?.group !== undefined && (target.groupScope ?? 'module') === 'cross-module' && target.enabled !== false) {
      const participants = [...new Set([...active, moduleId])]
      assertCrossModuleParticipantPaths(root, participants)
      const peerSnapshots = new Map<string, ModuleDefinitionSnapshot>()
      for (const id of participants) if (id !== moduleId) peerSnapshots.set(id, loadModuleDefinition(join(root, id)))
      const allPeers = [...rules, ...[...peerSnapshots.values()].flatMap(peer => peer.rules)]
      const groupExclusive = target.exclusive === true || allPeers.some(rule => rule.group === target.group
        && (rule.groupScope ?? 'module') === 'cross-module' && rule.exclusive === true)
      if (groupExclusive) {
        for (const peerRule of rules) if (peerRule !== target && peerRule.group === target.group && (peerRule.groupScope ?? 'module') === 'cross-module') peerRule.enabled = false
      }
      for (const [id, peer] of peerSnapshots) {
        overrides.set(id, { source: peer.source, rules: peer.rules })
        const peers = peer.rules.filter(rule => rule.group === target.group && (rule.groupScope ?? 'module') === 'cross-module')
        if (!groupExclusive || !peers.some(rule => rule.enabled !== false)) continue
        const nextRules = structuredClone(peer.rules)
        for (const peerRule of nextRules) if (peerRule.group === target.group && (peerRule.groupScope ?? 'module') === 'cross-module') peerRule.enabled = false
        crossCandidates.push({ snapshot: peer, commit: prepareModuleChanges(peer, { ...peer.source, rules: nextRules }) })
        overrides.set(id, { source: peer.source, rules: nextRules })
      }
    }
  }
  for (const candidate of crossCandidates) {
    const current = loadModuleDefinition(candidate.snapshot.dir, candidate.snapshot)
    if (current.revision !== candidate.snapshot.revision) throw rulesConflict('跨模块互斥成员已变化，请重新读取后保存')
  }
  assertCrossModuleGroups(root, active, overrides)
  const commit = prepareModuleChanges(snapshot, expected, renamed)
  if (request.validateOnly) return publicSnapshot(snapshot, undefined, rules)
  let saved: ModuleDefinitionSnapshot | undefined
  try {
    saved = commit()
    for (const candidate of crossCandidates) candidate.commit()
  } catch (error) {
    if (request.activateRuleId === undefined || crossCandidates.length === 0 || (saved === undefined && !(error instanceof ModuleWriteError && error.persisted))) throw error
    const committed = loadModuleDefinition(snapshot.dir, saved ?? snapshot)
    const pending = new ModuleWriteError(`目标规则已保存，但跨模块选择未完成；请用当前版本重试启用 ${request.activateRuleId}：${String((error as Error).message ?? error)}`, 500, 'rules-rebuild-failed', true, structuredClone(committed.revisions))
    pending.activationPending = request.activateRuleId
    throw pending
  }
  return publicSnapshot(saved, session)
}
