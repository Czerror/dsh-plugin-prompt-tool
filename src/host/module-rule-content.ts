import { basename, dirname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { compileRules, ruleCrossValidation, type CompiledRule } from '../../engine/rule-spec.mjs'
import type { RuleEdit, RuleRevisions } from '../shared/rules.ts'
import { writeNamedRuleFile } from './module-local-state.ts'
import { assertRuleFileId, readNamedModuleMeta, readNamedRuleBody, readNamedRuleSettings, readNamedVariables, reconcileNamedRuleDocument, rulePromptConfigOptions, ruleValueRevision, templateDependencyRevision, updateNamedRuleGeneration } from './module-slices.ts'
import { canonicalDirectory, ModuleWriteError, record, withModuleLock } from './module-write.ts'

const version = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value)
const conflict = (id: string): ModuleWriteError => new ModuleWriteError('规则 ' + id + ' 正文已变化，请重新读取', 409, 'rules-conflict')
const preStepOnly = (rules: CompiledRule[]): boolean => rules.every(rule => rule.executionScope === 'agent' && rule.actions.every(action => {
  const execution = action.execution
  return action.kind === 'inject-text' && record(execution)
    && execution.channel === 'agent/pre-step' && execution.phase === 'after-next' && execution.lifecycle === 'event'
}))

/** 只替换一份具名正文，改变全局校验约束时交给完整事务。 */
export function tryEditModuleRuleContent(directory: string, edit: RuleEdit, expectedRevisions: Partial<RuleRevisions>) {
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
    const { source, revision: manifestRevision, manifest } = readNamedModuleMeta(dir)
    if (manifest?.hasSourceAliases && (manifest.aliasRuleIds === undefined || manifest.aliasRuleIds.includes(id))) return undefined
    if (!Array.isArray(source.modules)) throw new ModuleWriteError('当前组合没有可编辑的 modules 清单')
    const settings = readNamedRuleSettings(dir)
    const state = settings.rules.get(id)
    if (!state) throw conflict(id)
    const before = readNamedRuleBody(dir, id)
    if (before.revision !== expectedRevisions.rules![id]) throw conflict(id)
    const { order, ...fields } = state
    const { enabled: _enabled, group: _group, groupScope: _scope, exclusive: _exclusive, ...content } = edit.rule!
    const rule = { ...content, ...fields }
    const variables = readNamedVariables(dir)
    const moduleConfig = record(source.moduleConfigs) ? source.moduleConfigs['rule-engine'] : undefined
    const strategy = record(moduleConfig) ? moduleConfig.strategyDir : undefined
    const dependencies = new Map<string, string | undefined>()
    const options = {
      moduleId: basename(dir),
      configOrder: { [id]: order },
      variables: variables.value,
      variablesEnabled: settings.variablesEnabled,
      promptConfigOptions: rulePromptConfigOptions(dir, strategy, dependency => {
        dependencies.set(dependency, templateDependencyRevision(dependency))
      }),
    }
    let deferUntilRequest: boolean
    try {
      const candidate = compileRules([rule], options)
      let previous
      try { previous = compileRules([{ ...before.content, ...fields }], options) }
      catch { return undefined }
      const beforeCross = ruleCrossValidation(previous, basename(dir))
      const afterCross = ruleCrossValidation(candidate, basename(dir))
      // 移除约束不会与其他规则引入新冲突；新配置 ID、独占段或投递标识仍需完整校验。
      if (!afterCross.configIds.every(configId => beforeCross.configIds.includes(configId))
        || !afterCross.complete.every((count, index) => count <= beforeCross.complete[index]!)
        || !afterCross.delivery.every(entry => beforeCross.delivery.some(previousEntry => isDeepStrictEqual(previousEntry, entry)))) return undefined
      deferUntilRequest = preStepOnly(candidate) && preStepOnly(previous)
    } catch (error) {
      if (error instanceof ModuleWriteError) throw error
      throw new ModuleWriteError(String((error as Error).message ?? error))
    }
    const ruleRevision = ruleValueRevision(content)
    const changed = ruleRevision !== before.revision
    const definitionRevision = updateNamedRuleGeneration(dir, manifestRevision, settings.revision, variables.revision,
      { id, rule, previousRuleRevision: before.revision, ruleRevision, dependencies }, () => {
        if (changed) writeNamedRuleFile(dir, id + '.yml', reconcileNamedRuleDocument(before.doc, content))
      }, deferUntilRequest && changed)
    return { rule, ruleRevision, definitionRevision, settingsRevision: settings.revision, variablesRevision: variables.revision,
      deferUntilRequest: deferUntilRequest && ruleRevision !== before.revision }
  })
}
