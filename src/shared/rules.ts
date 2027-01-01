import type { RuleEditorMeta as RuntimeRuleEditorMeta, RuleParameterMeta } from '../engine/rules/editor-types.ts'
import type { RuleDefinition } from '../engine/compile/rule-definition.ts'
import type { PublicationFields } from './publication.ts'

export type { RuleDefinition, RuleAction, RuleBranch, RuleCondition, RuleNode } from '../engine/compile/rule-definition.ts'

export const MAX_ASSISTED_INPUT_TARGET = 32768

export function isEventInjection(kind: unknown) {
  return kind === 'request-finish-inject' || kind === 'tool-settled-inject' || kind === 'ptc-state-lost-inject'
}

export function isRuntimeEvent(kind: unknown) {
  return isEventInjection(kind) || kind === 'ptc-dispatch-log-replace'
}

export function memoryFill(fill: string) {
  return fill === 'soul-self' ? 'memory-context' : fill === 'soul-self-changes' ? 'memory-context-changes' : fill
}

export function isReservedRuleFileName(id: string): boolean {
  return id.startsWith('_') || id.toLowerCase() === 'variables'
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id) || /[. ]$/.test(id)
}

export interface RuleEdit {
  previousId: string | null
  rule: RuleDefinition | null
  settingsChanged?: boolean
}

export interface RuleRevisions {
  rules: Record<string, string>
  settings: string
  variables: string
}

export const RULE_SETTING_KEYS = ['enabled', 'group', 'groupScope', 'exclusive'] as const satisfies readonly (keyof RuleDefinition)[]
type RuleSettingKey = typeof RULE_SETTING_KEYS[number]
export type RuleContent = Omit<RuleDefinition, RuleSettingKey>
export interface RuleSettings extends Pick<RuleDefinition, RuleSettingKey> { order: number }

export interface RulesRequest {
  expectedModuleId?: string
  expectedRevisions?: Partial<RuleRevisions>
  expectedRulesAbsent?: true
  createRule?: RuleDefinition
  edits?: RuleEdit[]
  activateRuleId?: string
  validateOnly?: boolean
  refreshOnly?: boolean
  expectedDefinitionRevision?: string
  compactEdit?: true
  baseDefinitionRevision?: string
}

export interface RuleEditorMeta {
  hostControls?: RuntimeRuleEditorMeta['hostControls']
  injectionPoints?: RuntimeRuleEditorMeta['injectionPoints']
  predicates: RuleParameterMeta[]
  composites: string[]
  actions: Array<RuleParameterMeta & Pick<RuntimeRuleEditorMeta['actions'][number], 'channel' | 'phase' | 'supportsWhen'> &
    Partial<Pick<RuntimeRuleEditorMeta['actions'][number], 'lifecycle' | 'stages' | 'degrade' | 'possibleStages'>>>
  waterfallPositions: string[]
}

export interface RulePublicationFields extends PublicationFields {
  effectiveGenerations?: Array<{ agentId: string; generation?: string }>
}

export interface CompactRulesSnapshot extends RulePublicationFields {
  rule: RuleDefinition
  ruleRevision: string
  definitionRevision: string
  settingsRevision: string
  variablesRevision: string
  meta: RuleEditorMeta
  createdRuleId?: string
}

export interface RulesSnapshot extends RulePublicationFields {
  definitionRevision?: string
  activationPending?: string
  rules: RuleDefinition[]
  revisions: RuleRevisions
  meta: RuleEditorMeta
  createdRuleId?: string
}
