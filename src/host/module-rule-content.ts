import { basename, dirname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { compileRules, ruleCrossValidation, type CompiledRule } from '../engine/rule-spec.ts'
import type { RuleEdit, RuleRevisions } from '../shared/rules.ts'
import { assertRuleFileId, rulePromptConfigOptions, ruleValueRevision, ruleWithSettings, withoutRuleSettings } from './module-projection.ts'
import { ruleOrderFields } from '../shared/module-config-order.ts'
import { namedDefinitionRevision, readNamedModuleMeta, readNamedRuleBody, readNamedVariables } from './module-snapshot.ts'
import { snapshotIdentity, type RuleEditSession } from './module-edit-session.ts'
import { reconcileNamedRuleDocument } from './module-yaml.ts'
import { rulesConflict, canonicalDirectory, ModuleWriteError, namedRulesDirectory, readNamedRuleBytes, record, revisionOf, withModuleLock, writeNamedRuleFile } from './module-write.ts'

const version = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value)
const conflict = (id: string): ModuleWriteError => rulesConflict('规则 ' + id + ' 正文已变化，请重新读取')
const preStepOnly = (rules: CompiledRule[]): boolean => rules.every(rule => rule.executionScope === 'agent' && rule.actions.every(action => {
  const execution = action.execution
  return action.kind === 'inject-text' && record(execution)
    && execution.channel === 'agent/pre-step' && execution.phase === 'after-next' && execution.lifecycle === 'event'
}))

export function tryEditModuleRuleContent(directory: string, edit: RuleEdit, expectedRevisions: Partial<RuleRevisions>,
  session?: RuleEditSession, baseDefinitionRevision?: string) {
  if (!record(edit) || !record(edit.rule) || typeof edit.previousId !== 'string' || edit.previousId !== edit.rule.id
    || (edit.settingsChanged !== undefined && edit.settingsChanged !== false)) return undefined
  if (Object.keys(edit).some(key => !['previousId', 'rule', 'settingsChanged'].includes(key))
    || !record(expectedRevisions) || !record(expectedRevisions.rules) || !version(expectedRevisions.rules[edit.previousId])) {
    throw new ModuleWriteError('规则修改项或版本对象不合法')
  }

  const id = edit.previousId
  assertRuleFileId(id)
  const dir = canonicalDirectory(directory)
  return withModuleLock(dirname(dir), basename(dir), () => {
    const { source, settings } = readNamedModuleMeta(dir, true)
    if (!Array.isArray(source.modules) && !Array.isArray(source.capabilities)) throw new ModuleWriteError('当前组合没有可编辑的能力清单')
    if (!settings) return undefined
    const state = settings.rules.get(id)
    if (!state) throw conflict(id)
    const rulesDir = namedRulesDirectory(dir)
    const before = readNamedRuleBody(rulesDir, id)
    if (before.revision !== expectedRevisions.rules![id]) throw conflict(id)
    const content = withoutRuleSettings(edit.rule!)
    const rule = ruleWithSettings(content, state)
    const variables = readNamedVariables(dir)
    const options = {
      moduleId: basename(dir),
      configOrder: { [id]: state.order },
      variables: variables.value,
      variablesEnabled: settings.variablesEnabled,
      promptConfigOptions: rulePromptConfigOptions(dir),
    }
    let deferUntilRequest: boolean
    try {
      const candidate = compileRules([rule], options)
      let previous
      try { previous = compileRules([ruleWithSettings(before.content, state)], options) }
      catch { return undefined }
      const beforeCross = ruleCrossValidation(previous, basename(dir))
      const afterCross = ruleCrossValidation(candidate, basename(dir))
      if (!afterCross.configIds.every(configId => beforeCross.configIds.includes(configId))
        || !afterCross.complete.every((count, index) => count <= beforeCross.complete[index]!)
        || !afterCross.delivery.every(entry => beforeCross.delivery.some(previousEntry => isDeepStrictEqual(previousEntry, entry)))) return undefined
      deferUntilRequest = preStepOnly(candidate) && preStepOnly(previous)
    } catch (error) {
      if (error instanceof ModuleWriteError) throw error
      throw new ModuleWriteError(String((error as Error).message ?? error))
    }
    const changed = !isDeepStrictEqual(content, before.content)
    const ruleRevision = changed ? ruleValueRevision(content) : before.revision
    const text = changed ? reconcileNamedRuleDocument(before, content).text : undefined
    const targetRevision = text === undefined ? before.textRevision : revisionOf(text)
    const identity = session && snapshotIdentity(dir, settings.textRevision, rulesDir)
    const current = identity === undefined ? undefined : session?.current(dir, identity)
    const known = current?.revision === baseDefinitionRevision ? current : undefined
    const members = known?.members ?? new Map<string, string>()
    const definitionRevision = namedDefinitionRevision(settings, variables, member => {
      if (member === id) return targetRevision
      const cached = members.get(member)
      if (cached !== undefined) return cached
      const revision = revisionOf(readNamedRuleBytes(rulesDir, member + '.yml'))
      if (session) members.set(member, revision)
      return revision
    })
    if (text !== undefined) writeNamedRuleFile(dir, id + '.yml', text)
    if (session && identity) {
      members.set(id, targetRevision)
      const placement = known?.placement && isDeepStrictEqual(ruleOrderFields(before.content), ruleOrderFields(rule))
        ? known.placement : undefined
      session.remember(dir, { revision: definitionRevision, identity, members, placement })
    }
    return { rule, ruleRevision, definitionRevision, settingsRevision: settings.revision, variablesRevision: variables.revision,
      deferUntilRequest: deferUntilRequest && changed }
  })
}
