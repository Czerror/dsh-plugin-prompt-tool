import type { RuleLayer } from '../registry/injection-layers.ts'

export type RuleCondition = Record<string, unknown>

export interface RuleAction extends Record<string, unknown> {
  id: string
  kind: string
  channelOrder?: number
  waterfallPosition?: 'default' | 'outermost'
}

export type RuleNode = RuleAction | RuleBranch
export interface RuleBranch extends Record<string, unknown> {
  kind?: never
  if: RuleCondition
  then: RuleNode[]
  else?: RuleNode[]
}

export interface RuleDefinition {
  id: string
  name?: string
  enabled?: boolean
  executionScope?: 'agent' | 'process'
  layer?: RuleLayer
  group?: string
  groupScope?: 'module' | 'cross-module'
  exclusive?: boolean
  if?: RuleCondition
  then: RuleNode[]
  else?: RuleNode[]
}
