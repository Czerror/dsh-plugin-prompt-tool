import { basename, dirname } from 'node:path'
import { isMap, parseDocument } from 'yaml'
import type { RuleYamlSnapshot } from '../shared/bridge-contract.ts'
import type { RuleContent, RuleDefinition, RuleSettings } from '../shared/rules.ts'
import { enabledModuleIds } from './config-store.ts'
import { assertCrossModuleGroups } from './module-rule-groups.ts'
import { acceptRuleYamlDrafts, assertRuleYamlDraftsCurrent, readRuleYamlDrafts, RuleYamlApplyError } from './module-rule-yaml.ts'
import type { RuleYamlDraft } from './module-rule-yaml.ts'
import { assertRuleFileId, assertVariableValues, commitModuleDefinition, loadModuleDefinition, ruleValueRevision, validateModuleDefinitionText } from './module-slices.ts'
import { invalidateModuleSpec } from './module-spec.ts'
import { canonicalDirectory, ModuleWriteError, record, serializeWithoutSharedAlias, withModuleLock } from './module-write.ts'
import { RULES_SETTINGS_FILE, RULES_VARIABLES_FILE } from './paths.ts'

export { RuleYamlApplyError } from './module-rule-yaml.ts'

const bodyFields = new Set(['id', 'name', 'executionScope', 'layer', 'if', 'then', 'else'])
const stateFields = new Set(['order', 'enabled', 'group', 'groupScope', 'exclusive'])
type RuleState = { rules: Record<string, RuleSettings>; variablesEnabled: boolean }

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function readYaml(draft: RuleYamlDraft): unknown {
  const doc = parseDocument(draft.text, { logLevel: 'silent' })
  const issue = doc.errors[0] ?? doc.warnings[0]
  if (issue) throw issue
  return doc.toJS()
}

function readBody(value: unknown, id: string): RuleContent {
  if (!record(value) || value.id !== id) throw new ModuleWriteError(`规则 id 必须为 ${id}`)
  const unknown = Object.keys(value).filter(key => !bodyFields.has(key))
  if (unknown.length) throw new ModuleWriteError(`规则正文含不允许的字段：${unknown.join('、')}`)
  return value as unknown as RuleContent
}

function readState(value: unknown): RuleState {
  if (!record(value) || !record(value.rules) || typeof value.variablesEnabled !== 'boolean'
    || Object.keys(value).some(key => key !== 'rules' && key !== 'variablesEnabled')) {
    throw new ModuleWriteError('共享设置必须包含规则状态 rules 和布尔值 variablesEnabled')
  }
  for (const [id, state] of Object.entries(value.rules)) {
    assertRuleFileId(id)
    if (!record(state) || Object.keys(state).some(key => !stateFields.has(key))
      || typeof state.order !== 'number' || !Number.isSafeInteger(state.order) || state.order < 0
      || (Object.hasOwn(state, 'enabled') && typeof state.enabled !== 'boolean')
      || (Object.hasOwn(state, 'exclusive') && typeof state.exclusive !== 'boolean')
      || (Object.hasOwn(state, 'group') && typeof state.group !== 'string')
      || (Object.hasOwn(state, 'groupScope') && state.groupScope !== 'module' && state.groupScope !== 'cross-module')) {
      throw new ModuleWriteError(`规则 ${id} 的设置字段或序号无效`)
    }
  }
  return value as unknown as RuleState
}

function shouldApply(draft: RuleYamlDraft, candidate: string, current: string): boolean {
  if (candidate === current || candidate === draft.baseRevision) return false
  if (current !== draft.baseRevision) throw new RuleYamlApplyError([draft.name], '已提交版本和工作副本都有不同改动')
  return true
}

export interface ApplyRuleYamlResult extends RuleYamlSnapshot {
  persisted: true
  changed: boolean
  draftStatusError?: string
  declaredKeys?: string[]
}

/** 只采纳所选成员的领域字段，所有改动共享同一个本地提交。 */
export function applyRuleYaml(directory: string, names: readonly string[]): ApplyRuleYamlResult {
  if (!Array.isArray(names) || names.length === 0 || names.some(name => typeof name !== 'string') || new Set(names).size !== names.length) {
    throw new ModuleWriteError('请选择至少一个不重复的规则 YAML 文件')
  }
  const dir = canonicalDirectory(directory)
  return withModuleLock(dirname(dir), basename(dir), () => {
    const current = loadModuleDefinition(dir)
    const drafts = readRuleYamlDrafts(dir, names, current)
    const adopted = new Map<string, string>()
    const bodies = new Map<string, RuleContent>()
    let settings: RuleState | undefined
    let variables: Record<string, string> | undefined
    for (const draft of drafts) {
      try {
        const value = readYaml(draft)
        if (draft.name === RULES_SETTINGS_FILE) {
          const state = readState(value)
          const revision = ruleValueRevision(state)
          adopted.set(draft.name, revision)
          if (shouldApply(draft, revision, current.revisions.settings)) {
            const entries = Object.entries(state.rules)
            if (entries.length !== current.rules.length || entries.some(([id]) => !Object.hasOwn(current.revisions.rules, id))) {
              throw new ModuleWriteError('共享设置必须恰好包含全部现有规则')
            }
            if (entries.some(([id, state]) => state.order !== current.configOrder[id])
              && new Set(entries.map(([, rule]) => rule.order)).size !== entries.length) {
              throw new ModuleWriteError('规则序号不能重复')
            }
            settings = state
          }
        } else if (draft.name === RULES_VARIABLES_FILE) {
          assertVariableValues(value)
          const revision = ruleValueRevision(value)
          adopted.set(draft.name, revision)
          if (shouldApply(draft, revision, current.revisions.variables)) variables = value
        } else {
          const id = draft.name.slice(0, -4)
          const body = readBody(value, id)
          const revision = ruleValueRevision(body)
          adopted.set(draft.name, revision)
          if (shouldApply(draft, revision, current.revisions.rules[id]!)) bodies.set(id, body)
        }
      } catch (error) {
        if (error instanceof RuleYamlApplyError) throw error
        throw new RuleYamlApplyError([draft.name], errorMessage(error), 400)
      }
    }

    const beforeReplace = () => assertRuleYamlDraftsCurrent(dir, drafts)
    let committed = current
    if (settings || variables || bodies.size > 0) {
      const expected = { ...current.source }
      const doc = current.doc
      if (settings || bodies.size > 0) {
        const rules = ((current.source.rules ?? []) as RuleDefinition[]).map(rule => {
          const replacement = bodies.get(rule.id)
          if (!settings && !replacement) return rule
          const { enabled, group, groupScope, exclusive, ...body } = rule
          if (settings) {
            const { order: _order, ...fields } = settings.rules[rule.id]!
            return { ...(replacement ?? body), ...fields }
          }
          return {
            ...replacement!,
            ...(enabled === undefined ? {} : { enabled }),
            ...(group === undefined ? {} : { group }),
            ...(groupScope === undefined ? {} : { groupScope }),
            ...(exclusive === undefined ? {} : { exclusive }),
          }
        })
        const moduleId = basename(dir), root = dirname(dir)
        try {
          assertCrossModuleGroups(root, [...new Set([...enabledModuleIds(root), moduleId])], new Map([[moduleId, rules]]))
        } catch (error) {
          throw new RuleYamlApplyError(settings ? [RULES_SETTINGS_FILE] : [...bodies.keys()].map(id => id + '.yml'),
            errorMessage(error), error instanceof ModuleWriteError ? error.status : 400)
        }
        if (Object.hasOwn(current.source, 'rules')) {
          expected.rules = rules
          doc.set('rules', rules)
        }
      }
      if (settings) {
        const orders = Object.entries(settings.rules)
        if (orders.some(([id, state]) => state.order !== current.configOrder[id])) {
          const order = { ...current.source.configOrder as Record<string, number>, ...Object.fromEntries(orders.map(([id, state]) => [id, state.order])) }
          const node = doc.get('configOrder', true)
          if (isMap(node)) {
            for (const [id, state] of orders) if (node.get(id) !== state.order) node.set(id, state.order)
          } else {
            doc.set('configOrder', doc.createNode(order))
          }
          expected.configOrder = order
        }
        if (settings.variablesEnabled !== current.variablesEnabled) {
          if (settings.variablesEnabled) {
            doc.delete('variablesEnabled')
            delete expected.variablesEnabled
          } else {
            doc.set('variablesEnabled', false)
            expected.variablesEnabled = false
          }
        }
      }
      if (variables) {
        doc.set('variables', variables)
        expected.variables = variables
      }
      const changedFiles = drafts.filter(draft =>
        draft.name === RULES_SETTINGS_FILE ? settings : draft.name === RULES_VARIABLES_FILE ? variables : bodies.has(draft.name.slice(0, -4)),
      ).map(draft => draft.name)
      let prepared
      try {
        const text = serializeWithoutSharedAlias(doc, expected, 'YAML 共享引用会改变其他定义；请先解除相关引用后再编辑')
        prepared = validateModuleDefinitionText(dir, text)
      } catch (error) {
        throw new RuleYamlApplyError(changedFiles, errorMessage(error), 400)
      }
      try {
        committed = commitModuleDefinition(current, prepared.text, prepared, { locked: true, beforeReplace })
      } catch (error) {
        if (error instanceof RuleYamlApplyError) throw error
        throw new RuleYamlApplyError(changedFiles, errorMessage(error), error instanceof ModuleWriteError ? error.status : 500)
      }
      invalidateModuleSpec(dir)
    } else beforeReplace()

    const changed = committed.revision !== current.revision
    const result = { persisted: true as const, changed, ...(changed ? { declaredKeys: Object.keys(committed.source) } : {}) }
    try {
      return { ...acceptRuleYamlDrafts(dir, drafts, committed, adopted), ...result }
    } catch (error) {
      // 本地提交已完成。回执失败仅影响比较基线，草稿仍可再次应用。
      return { files: [], definitionRevision: committed.revision, ...result, draftStatusError: errorMessage(error) }
    }
  })
}
