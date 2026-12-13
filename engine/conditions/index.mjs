import { indexDefinitions } from '#rule-engine/registry/definitions'
import { conditionTree, bindConditionTree } from '#rule-engine/compile/condition-tree'
import { createTextPredicate, MATCH_OPTIONS, TEXT_DEFAULTS } from './text.mjs'
import { createPhasePredicate } from './phase.mjs'
import { createSourcePredicate } from './source.mjs'
import { createCountPredicate, COUNT_DEFAULTS, COUNT_OPTIONS } from './count.mjs'
import { createNameListPredicate } from './names.mjs'
import { createSessionStatePredicate } from './session.mjs'
import { createPresetPredicate } from './preset.mjs'
import { createScopePredicate } from './scope.mjs'
import { createAnchorPredicate, ANCHOR_DEFAULTS, ANCHOR_FIELDS, ANCHOR_SUBJECTS } from './anchor.mjs'
import { createVariablePredicate, VARIABLE_DEFAULTS, VARIABLE_OPTIONS } from './variable.mjs'
import { createManifestPredicate } from './manifest.mjs'
import { createSoulPredicate } from './soul.mjs'
import { createToolPredicate } from './tool.mjs'
import { withAvailableInput } from './availability.mjs'
import { composite } from './composite.mjs'
import { COMPOSITE_OPERATORS } from './operators.mjs'
export * from './text.mjs'
export * from './phase.mjs'
export * from './source.mjs'
export * from './count.mjs'
export * from './names.mjs'
export * from './session.mjs'
export * from './preset.mjs'
export * from './scope.mjs'
export * from './anchor.mjs'
export * from './variable.mjs'
export * from './manifest.mjs'
export * from './soul.mjs'
export { subjectOf, channelTextSubjects, channelFactSubjects, FACT_PREDICATE_SUBJECTS } from './subject.mjs'
export { composite } from './composite.mjs'
const matchFields = ['subject', 'keys', 'secondaryKeys', 'mode', 'logic', 'caseSensitive', 'wholeWords', 'wordBoundary', 'useRegex']
export const CONDITIONS = indexDefinitions('规则条件', Object.entries({
  text: { factory: createTextPredicate, fields: [...matchFields, 'minChars', 'maxChars'], example: { subject: 'userMessage', keys: ['keyword'] }, options: MATCH_OPTIONS, defaults: TEXT_DEFAULTS },
  phase: { requireInput: true, factory: createPhasePredicate, fields: ['promoted', 'compacted', 'subscribe', 'promoteOn', 'promoteEvents', 'includeSubagents', 'promoteGate', 'promoteAfterFirstResponse', 'promoteAfterFirstTool', 'maxPromoteSteps', 'reasoningPattern', 'reasoningNegativePattern', 'reasoningFlags'],
    example: { promoted: false }, defaults: { promoted: true }, options: { promoteOn: ['tool-call', 'assistant-message', 'either'] },
    dependencies: ['promotionPool'], bind: (options, context) => createPhasePredicate({ ...options, promotionPool: context.promotionPool }) },
  source: { factory: createSourcePredicate, fields: ['kind', 'plugin', 'caseSensitive', 'match'], example: { kind: 'user' }, defaults: { match: 'exact' }, options: { match: ['exact', 'prefix'] } },
  count: { requireInput: true, factory: createCountPredicate, fields: ['of', 'per', 'min', 'max', 'every', 'includeCurrent', 'delegated'], example: { of: 'tool-call', per: 'turn', min: 1 },
    defaults: COUNT_DEFAULTS, options: COUNT_OPTIONS },
  names: { factory: createNameListPredicate, fields: ['allow', 'deny', 'caseSensitive'], example: { allow: ['bash'] } },
  session: { requireInput: true, factory: createSessionStatePredicate, fields: ['type', 'present', 'delegated'], example: { type: 'user/message', present: false }, defaults: { present: false } },
  preset: { requireInput: true, factory: createPresetPredicate, fields: ['presetId'], example: { presetId: 'preset-id' },
    dependencies: ['ctx', 'standingMountFor'], bind: (options, context) => createPresetPredicate({ ...options, ctx: context.ctx, standingMountFor: context.standingMountFor }) },
  scope: { requireInput: true, factory: createScopePredicate, fields: ['audience', 'modelScope'], example: { audience: 'main', modelScope: 'all' }, defaults: { modelScope: 'all' } },
  anchor: { factory: createAnchorPredicate, fields: ANCHOR_FIELDS, example: { subject: 'assistantReasoning', keys: ['确认'], mode: 'prefix' },
    defaults: ANCHOR_DEFAULTS, options: { ...MATCH_OPTIONS, subject: ANCHOR_SUBJECTS }, dependencies: ['resolveAction'] },
  variable: { factory: createVariablePredicate, fields: ['key', 'op', 'value', 'scope'], example: { key: 'quota', op: 'lte', value: '0', scope: 'effective' },
    defaults: VARIABLE_DEFAULTS, options: VARIABLE_OPTIONS, dependencies: ['variableStore', 'moduleId'],
    bind: (options, context) => createVariablePredicate(options, { store: context.variableStore, moduleId: context.moduleId }) },
  manifest: { factory: createManifestPredicate, fields: ['ok'], example: { ok: true }, dependencies: ['manifestCheck', 'moduleId'] },
  soul: { factory: createSoulPredicate, fields: ['pending'], example: { pending: true }, dependencies: ['soulReminder', 'moduleId'] },
  tool: { factory: createToolPredicate, fields: ['name'], example: { name: 'tool_name' }, dependencies: ['ctx'] },
}))
export const PREDICATE_FACTORIES = Object.freeze(Object.fromEntries(Object.entries(CONDITIONS).map(([id, entry]) => [id, entry.factory])))
export const PREDICATE_EXAMPLES = Object.fromEntries(Object.entries(CONDITIONS).map(([id, entry]) => [id, entry.example]))
export { COMPOSITE_OPERATORS }

function createPredicate(kind, options, context) {
  const definition = CONDITIONS[kind]
  const predicate = (definition.bind ?? definition.factory)(options, context)
  return definition.requireInput ? withAvailableInput(kind, options, predicate) : predicate
}

export function compileConditionTree(trees) {
  return conditionTree(trees, CONDITIONS, COMPOSITE_OPERATORS, (kind, options) => createPredicate(kind, options, {}))
}

export function bindConditions(tree, context = {}) {
  return bindConditionTree(tree, (kind, options) => createPredicate(kind, options, context), composite)
}

export function compileWhen(node, context = {}) {
  if (node == null) return undefined
  return bindConditions(conditionTree({ when: node, actions: {} }, CONDITIONS, COMPOSITE_OPERATORS), context).when
}
