import { basename, dirname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parseDocument } from 'yaml'
import type { RuleYamlSnapshot } from '../shared/bridge-contract.ts'
import type { RuleContent, RuleDefinition, RuleSettings } from '../shared/rules.ts'
import { enabledModuleIds } from './config-store.ts'
import { assertCrossModuleGroups } from './module-rule-groups.ts'
import { readRuleYamlDrafts, ruleYamlError } from './module-rule-yaml.ts'
import { commitModuleDefinition, loadModuleDefinition, reconcileModuleDefinition } from './module-slices.ts'
import { invalidateModuleSpec } from './module-spec.ts'
import { ModuleWriteError, record } from './module-write.ts'
import { RULES_SETTINGS_FILE, RULES_VARIABLES_FILE } from './paths.ts'

const stateFields = new Set(['order', 'enabled', 'group', 'groupScope', 'exclusive'])
type RuleState = { rules: Record<string, RuleSettings>; variablesEnabled: boolean }

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function validationFile(files: string[], reason: string, rules: readonly RuleDefinition[]): string {
  if (files.includes(RULES_SETTINGS_FILE)
    && (reason.startsWith('variablesEnabled ') || reason.startsWith('configOrder ') || reason.startsWith('规则 '))) return RULES_SETTINGS_FILE
  if (files.includes(RULES_VARIABLES_FILE)
    && (reason.startsWith('variables ') || reason.startsWith('变量'))) return RULES_VARIABLES_FILE
  // 规则编译器以 rules[index] 或 rule <id> 开头；后续位置可以指向任意字段或分支。
  const rule = rules.reduce<RuleDefinition | undefined>((best, candidate, index) => {
    if (best && best.id.length >= candidate.id.length) return best
    const prefix = `rule ${candidate.id}`
    return reason.startsWith(`rules[${index}] `) || reason.startsWith(prefix + '.') || reason.startsWith(prefix + ':') ? candidate : best
  }, undefined)
  if (rule) {
    const name = rule.id + '.yml'
    if (files.includes(name)) return name
    if (files.includes(RULES_SETTINGS_FILE)) return RULES_SETTINGS_FILE
  }
  const relatedRules = reason.startsWith('rules:') ? files.filter(name => name !== RULES_VARIABLES_FILE) : files
  return (relatedRules.length ? relatedRules : files).join('、')
}

function readBody(value: unknown, id: string): RuleContent {
  if (!record(value) || value.id !== id) throw new ModuleWriteError(`规则 id 必须为 ${id}`)
  const shared = Object.keys(value).filter(key => stateFields.has(key))
  if (shared.length) throw new ModuleWriteError(`请在 ${RULES_SETTINGS_FILE} 编辑共享字段：${shared.join('、')}`)
  return value as unknown as RuleContent
}

function readState(value: unknown, members: Record<string, string>): RuleState {
  if (!record(value) || !record(value.rules) || !Object.hasOwn(value, 'variablesEnabled') || Object.keys(value).length !== 2
    || Object.keys(value.rules).length !== Object.keys(members).length) throw new ModuleWriteError('共享设置必须包含现有规则状态和变量开关')
  for (const [id, state] of Object.entries(value.rules)) {
    if (!Object.hasOwn(members, id) || !record(state) || !Object.hasOwn(state, 'order') || Object.keys(state).some(key => !stateFields.has(key))) {
      throw new ModuleWriteError(`规则 ${id} 的共享设置无效`)
    }
  }
  return value as unknown as RuleState
}

export interface ApplyRuleYamlResult extends RuleYamlSnapshot {
  persisted: true
  changed: boolean
  publishRequired: boolean
  draftStatusError?: string
  declaredKeys?: string[]
}

/** 只采纳所选成员的领域字段，所有改动共享同一个本地提交。 */
export function applyRuleYaml(directory: string, names: readonly string[]): ApplyRuleYamlResult {
  const current = loadModuleDefinition(directory)
  const { drafts, accept } = readRuleYamlDrafts(current, names)
  const edited = drafts.filter(draft => draft.changed)
  const source = { ...current.source }
  const bodies = new Map<string, RuleContent>()
  let settings: RuleState | undefined
  for (const draft of edited) {
    try {
      const doc = parseDocument(draft.text, { logLevel: 'silent' })
      const issue = doc.errors[0] ?? doc.warnings[0]
      if (issue) throw issue
      const value: unknown = doc.toJS()
      if (draft.name === RULES_SETTINGS_FILE) settings = readState(value, current.revisions.rules)
      else if (draft.name === RULES_VARIABLES_FILE) {
        if (!isDeepStrictEqual(value, current.variables)) source.variables = value
      } else {
        const id = draft.name.slice(0, -4)
        bodies.set(id, readBody(value, id))
      }
    } catch (error) {
      throw ruleYamlError(draft.name, error, 400)
    }
  }

  let rules = (source.rules ?? []) as RuleDefinition[]
  if (settings || bodies.size) {
    rules = rules.map(rule => {
      const selected = settings?.rules[rule.id], replacement = bodies.get(rule.id)
      if (!selected && !replacement) return rule
      const body = replacement ?? Object.fromEntries(Object.entries(rule).filter(([key]) => !stateFields.has(key)))
      const state = selected ?? Object.fromEntries(Object.entries(rule).filter(([key]) => stateFields.has(key)))
      const { order: _order, ...fields } = state
      return { ...body, ...fields } as RuleDefinition
    })
    if (Object.hasOwn(source, 'rules')) source.rules = rules
    const root = dirname(current.dir), moduleId = basename(current.dir)
    try {
      assertCrossModuleGroups(root, [...new Set([...enabledModuleIds(root), moduleId])], new Map([[moduleId, rules]]))
    } catch (error) {
      throw ruleYamlError(settings ? RULES_SETTINGS_FILE : [...bodies.keys()].map(id => id + '.yml').join('、'), error, 400)
    }
  }
  if (settings) {
    const orders = Object.entries(settings.rules).map(([id, state]) => [id, state.order] as const)
    if (orders.some(([id, order]) => order !== current.configOrder[id])) {
      source.configOrder = { ...current.source.configOrder as Record<string, number>, ...Object.fromEntries(orders) }
    }
    if (settings.variablesEnabled === true) {
      if (!current.variablesEnabled) delete source.variablesEnabled
    } else source.variablesEnabled = settings.variablesEnabled
  }

  let committed = current
  if (edited.length) {
    try {
      committed = commitModuleDefinition(current, reconcileModuleDefinition(current, source))
    } catch (error) {
      const files = edited.map(draft => draft.name)
      throw ruleYamlError(validationFile(files, errorMessage(error), rules), error, 500)
    }
  }
  const changed = committed.revision !== current.revision
  const publishRequired = committed.revisions.settings !== current.revisions.settings
    || [...bodies.keys()].some(id => committed.revisions.rules[id] !== current.revisions.rules[id])
  if (publishRequired) invalidateModuleSpec(current.dir)
  const result = { persisted: true as const, changed, publishRequired, ...(changed ? { declaredKeys: Object.keys(committed.source) } : {}) }
  try {
    return { ...accept(edited, committed), ...result }
  } catch (error) {
    return { files: [], definitionRevision: committed.revision, ...result, draftStatusError: errorMessage(error) }
  }
}
