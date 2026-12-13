import type { RuleEditorMeta as RuntimeRuleEditorMeta, RuleParameterMeta } from '../../engine/rule-spec.mjs'
import type { InjectionPoint } from './engine-capabilities.ts'
import type { PublicationFields } from './publication.ts'

export type RuleCondition = Record<string, unknown>

export interface RuleAction extends Record<string, unknown> {
  id: string
  kind: string
  channelOrder?: number
  waterfallPosition?: 'default' | 'outermost'
}

export interface RuleDefinition {
  id: string
  name?: string
  enabled?: boolean
  executionScope?: 'agent' | 'process'
  layer?: InjectionPoint
  group?: string
  groupScope?: 'module' | 'cross-module'
  exclusive?: boolean
  if?: RuleCondition
  then: RuleAction[]
  else?: RuleAction[]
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
export type RuleContent = Omit<RuleDefinition, 'enabled' | 'group' | 'groupScope' | 'exclusive'>
export interface RuleSettings { order: number; enabled?: boolean; group?: string; groupScope?: 'module' | 'cross-module'; exclusive?: boolean }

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
