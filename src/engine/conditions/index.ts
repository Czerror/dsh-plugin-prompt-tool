import type { ConditionPlan, Fields, Predicate } from '../compile/condition-tree.ts'
import type { MountRuleSourcesOptions } from '../rule-runtime.ts'
import { indexDefinitions } from '../registry/definitions.ts'
import { conditionTree, bindConditionTree } from '../compile/condition-tree.ts'
import { createTextPredicate, MATCH_OPTIONS, TEXT_DEFAULTS } from './text.ts'
import { createPhasePredicate } from './phase.ts'
import { createSourcePredicate } from './source.ts'
import { createCountPredicate, COUNT_DEFAULTS, COUNT_OPTIONS } from './count.ts'
import { createNameListPredicate } from './names.ts'
import { createScopePredicate, createSessionStatePredicate } from './session.ts'
import { createPresetPredicate } from './preset.ts'
import { createAdmittingPredicate, createAutoReviewPredicate, AUTO_REVIEW_KINDS } from './projection.ts'
import { createAnchorPredicate, ANCHOR_DEFAULTS, ANCHOR_FIELDS, ANCHOR_SUBJECTS } from './anchor.ts'
import { createVariablePredicate, VARIABLE_DEFAULTS, VARIABLE_OPTIONS } from './variable.ts'
import { createActivityPredicate, activityStatuses } from '../session-activity.ts'
import { createManifestPredicate, createMemoryPredicate } from './manifest.ts'
import { createToolPredicate } from './tool.ts'
import { withAvailableInput } from './availability.ts'
import { composite } from './composite.ts'
import { COMPOSITE_OPERATORS } from '../anchor-match.ts'
import { SUBJECT_FIELDS } from '../condition-facts.ts'
export * from './text.ts'
export * from './phase.ts'
export * from './source.ts'
export * from './count.ts'
export * from './names.ts'
export * from './session.ts'
export * from './preset.ts'
export * from './anchor.ts'
export * from './variable.ts'
export * from './manifest.ts'
export { subjectOf, channelTextSubjects, channelFactSubjects, FACT_PREDICATE_SUBJECTS } from './subject.ts'
export { composite } from './composite.ts'
export interface ConditionContext extends Pick<MountRuleSourcesOptions, 'agent' | 'promotionPool' | 'variableStore' | 'manifestCheck' | 'memoryReminder'> {
  ctx?: { get(name: string): unknown }
  moduleId?: string
  resolveAction?(id: string): Fields | undefined
}
interface ConditionDefinition {
  factory(options: Fields, context: ConditionContext): Predicate
  bind?(options: Fields, context: ConditionContext): Predicate
  requireInput?: boolean
  fields: readonly string[]
  example: Fields
  options?: Fields
  defaults?: Fields
  dependencies?: string[]
}

const matchFields = ['subject', 'keys', 'secondaryKeys', 'mode', 'logic', 'caseSensitive', 'wholeWords', 'wordBoundary', 'useRegex']
export const CONDITIONS = indexDefinitions<ConditionDefinition>('规则条件', Object.entries<ConditionDefinition>({
  text: { factory: createTextPredicate, fields: [...matchFields, 'minChars', 'maxChars'], example: { subject: 'userMessage', keys: ['keyword'] }, options: MATCH_OPTIONS, defaults: TEXT_DEFAULTS },
  phase: { requireInput: true, factory: createPhasePredicate, fields: ['promoted', 'compacted', 'subscribe', 'promoteOn', 'promoteEvents', 'includeSubagents', 'promoteGate', 'promoteAfterFirstResponse', 'promoteAfterFirstTool', 'maxPromoteSteps', 'reasoningPattern', 'reasoningNegativePattern', 'reasoningFlags'],
    example: { promoted: false }, defaults: { promoted: true }, options: { promoteOn: ['tool-call', 'assistant-message', 'either'] },
    dependencies: ['promotionPool'], bind: (options, context) => createPhasePredicate({ ...options, promotionPool: context.promotionPool }) },
  source: { factory: createSourcePredicate, fields: ['kind', 'plugin', 'caseSensitive', 'match'], example: { kind: 'user' }, defaults: { match: 'exact' }, options: { match: ['exact', 'prefix'] } },
  count: { requireInput: true, factory: createCountPredicate, fields: ['of', 'per', 'min', 'max', 'every', 'includeCurrent', 'delegated'], example: { of: 'tool-call', per: 'turn', min: 1 },
    defaults: COUNT_DEFAULTS, options: COUNT_OPTIONS },
  names: { factory: createNameListPredicate, fields: ['allow', 'deny', 'caseSensitive'], example: { allow: ['bash'] } },
  session: { requireInput: true, factory: createSessionStatePredicate, fields: ['type', 'present', 'delegated'], example: { type: 'user/message', present: false }, defaults: { present: false } },
  admitting: { factory: createAdmittingPredicate, fields: ['present'], example: { present: true }, dependencies: ['ctx'] },
  autoReview: { factory: createAutoReviewPredicate, fields: ['kind'], example: { kind: 'reviewed' }, options: { kind: AUTO_REVIEW_KINDS }, dependencies: ['ctx'] },
  preset: { requireInput: true, factory: createPresetPredicate, fields: ['presetId'], example: { presetId: 'preset-id' },
    dependencies: ['ctx'], bind: (options, context) => createPresetPredicate({ ...options, ctx: context.ctx }) },
  scope: { requireInput: true, factory: createScopePredicate, fields: ['audience', 'modelScope'], example: { audience: 'main', modelScope: 'all' }, defaults: { modelScope: 'all' } },
  anchor: { factory: createAnchorPredicate, fields: ANCHOR_FIELDS, example: { subject: 'assistantReasoning', keys: ['确认'], mode: 'prefix' },
    defaults: ANCHOR_DEFAULTS, options: { ...MATCH_OPTIONS, subject: ANCHOR_SUBJECTS }, dependencies: ['resolveAction'] },
  variable: { factory: createVariablePredicate, fields: ['key', 'op', 'value', 'scope'], example: { key: 'quota', op: 'lte', value: '0', scope: 'effective' },
    defaults: VARIABLE_DEFAULTS, options: VARIABLE_OPTIONS, dependencies: ['variableStore', 'moduleId'],
    bind: (options, context) => createVariablePredicate(options, { store: context.variableStore, moduleId: context.moduleId }) },
  manifest: { factory: createManifestPredicate, fields: ['ok'], example: { ok: true }, dependencies: ['manifestCheck', 'moduleId'] },
  memory: { factory: createMemoryPredicate, fields: ['pending'], example: { pending: true }, dependencies: ['memoryReminder', 'moduleId'] },
  tool: { factory: createToolPredicate, fields: ['name'], example: { name: 'tool_name' }, dependencies: ['ctx'] },
  activity: { factory: createActivityPredicate, fields: ['moduleId', 'activityId', 'state', 'status', 'match', 'op', 'value'],
    example: { activityId: 'memory-overview', state: 'pending', op: 'gte', value: '3' }, defaults: { match: 'any' },
    options: { status: activityStatuses, match: ['any', 'all', 'none'], op: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte'] },
    dependencies: ['ctx', 'moduleId'] },
}))
export const PREDICATE_FACTORIES = Object.freeze(Object.fromEntries(Object.entries(CONDITIONS).map(([id, entry]) => [id, entry.factory])))
export const PREDICATE_EXAMPLES = Object.fromEntries(Object.entries(CONDITIONS).map(([id, entry]) => [id, entry.example]))
export { COMPOSITE_OPERATORS }

function createPredicate(kind: string, options: Fields, context: ConditionContext) {
  const definition = CONDITIONS[kind]!
  const predicate = (definition.bind ?? definition.factory)(options, context)
  return definition.requireInput ? withAvailableInput(kind, options, predicate) : predicate
}

export function compileConditionTree(trees: Parameters<typeof conditionTree>[0]) {
  return conditionTree(trees, CONDITIONS, COMPOSITE_OPERATORS, (kind, options, action) => {
    if (action && kind === 'text' && (typeof options.subject !== 'string' || !Object.hasOwn(SUBJECT_FIELDS, options.subject))) {
      throw new TypeError(`text.subject must be one of ${Object.keys(SUBJECT_FIELDS).join(', ')}`)
    }
    createPredicate(kind, options, {})
  })
}

export function bindConditions(tree: ConditionPlan, context: ConditionContext = {}) {
  return bindConditionTree(tree, (kind, options) => createPredicate(kind, options, context), composite)
}

export function compileWhen(node: unknown, context: ConditionContext = {}) {
  if (node == null) return undefined
  return bindConditions(conditionTree({ when: node, actions: {} }, CONDITIONS, COMPOSITE_OPERATORS), context).when
}
