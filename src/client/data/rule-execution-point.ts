import type { EngineMeta } from '../prompt-tool-types.ts'
import { eventExecution, injectionExecution, type RuleExecutionPoint } from '../../engine/compile/execution-point.ts'
import type { RuleAction, RuleDefinition, RuleEditorMeta } from '../../shared/rules.ts'

export function ruleExecutionPoint(action: RuleAction, rule: RuleDefinition, meta: RuleEditorMeta): RuleExecutionPoint | undefined {
  const entry = meta.actions.find(candidate => candidate.kind === action.kind)
  if (!entry) return undefined
  if (action.kind !== 'inject-text') return eventExecution(entry, entry.possibleStages ?? entry.stages ?? ['event'], action)
  return injectionExecution(action.config, rule.layer, meta.injectionPoints ?? {})
}

export function isRuntimeEvent(kind: unknown) {
  return kind === 'request-finish' || kind === 'tool-settled' || kind === 'ptc-state-lost' || kind === 'ptc-dispatch-log'
}

export function actionDraft(entry: RuleEditorMeta['actions'][number], id: string, rule: RuleDefinition, meta: RuleEditorMeta): RuleAction {
  const action = { ...structuredClone(entry.example), id, kind: entry.kind } as RuleAction
  if (isRuntimeEvent(action.kind)) action.text = ''
  if (action.kind === 'inject-text' && rule.layer && Object.hasOwn(meta.injectionPoints ?? {}, rule.layer)) {
    const config = action.config as Record<string, unknown>
    delete config.layer
  }
  return action
}

export function conditionFields(entry: RuleEditorMeta['predicates'][number], value: Record<string, unknown>): Record<string, unknown> {
  const fields = { ...entry.defaults, ...value }
  if (entry.kind === 'count') return { min: undefined, max: undefined, every: undefined, ...fields }
  if (entry.kind === 'scope') return { audience: '', ...fields }
  if (entry.kind === 'text' || entry.kind === 'anchor') return { keys: [], ...fields }
  return fields
}

export function injectionStrategies(layer: unknown, meta: EngineMeta, current: unknown): readonly string[] {
  const contract = typeof layer === 'string' && Object.hasOwn(meta.layerContracts, layer)
    ? meta.layerContracts[layer as keyof typeof meta.layerContracts] : undefined
  const allowed = contract?.strategies ?? meta.strategies
  return typeof current === 'string' && !allowed.includes(current) ? [...allowed, current] : allowed
}
