import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AssembleContext, AssembledContext, AssembledSection, PromptPresentation } from '@deepseek-ai/dsh-system-prompt'
import type { Action } from './actions/shared.ts'
import type { CompiledRule, CompiledRuleAction } from './compile/rule-definition.ts'
import type { ReportOutcome } from './host-control-catalog.ts'
import type { BoundEntry } from './runtime/bind-rule.ts'
import { actionMatches, type Entry, type RuleFrame } from './conditions/evaluation.ts'
import { bindHostDependency } from './conditions/host-dependencies.ts'
import { toolStepFor } from './tool-scope.ts'

const owners = new WeakMap<Agent, object>()
const partialReason = 'message-shape-guards only normalizes ordinary prompt sections and runtime context; complete sections and malformed messages are unsupported'
export const isMessageShapeGuardsAction = (action: CompiledRuleAction) => action?.kind === 'host-control' && action.capability === 'message-shape-guards'
export function validateMessageShapeGuardsAction(action: Action) {
  if (action.value !== true) throw new TypeError('message-shape-guards.value must be true')
  if (action.maxPerTurn !== undefined || action.waterfallPosition !== undefined && action.waterfallPosition !== 'default') throw new TypeError('message-shape-guards is prepared before assemble')
}
export function bindMessageShapeGuardsDependencies(rule: CompiledRule, moduleId: string, onOutcome: ReportOutcome) {
  const controls = rule.actions.filter(isMessageShapeGuardsAction).map(action => ({ action, dependent: new Set(rule.actions.filter(candidate => action.branchPath.every((part, index) => candidate.branchPath[index] === part)).map(candidate => candidate.id)) }))
  if (controls.length === 0) return
  const available = (entry: Entry, frame: RuleFrame) => {
    const applicable = controls.find(({ action, dependent }) => dependent.has((entry.ruleActionId ?? entry.id)!)
      && actionMatches({ rule, action, id: action.id, actionWhen: action.actionWhen, bypassRuleWhen: action.bypassRuleWhen }, checkingFrame(frame)))
    if (applicable === undefined) return true
    try { onOutcome?.({ moduleId, ruleId: rule.id, actionId: applicable.action.id, channel: 'host:message-shape-guards', outcome: 'unavailable', identityOutcome: 'condition-unavailable', reason: partialReason, definitionRevision: rule.definitionRevision, agentId: frame.subject?.agent?.id }) } catch {}
    return false
  }
  bindHostDependency(rule, 'before', { key: 'message-shape-guards', skip: frame => frame.ignoreMessageShapeGuardsDependency === true, available })
}
function checkingFrame(frame: RuleFrame): RuleFrame {
  return { ...frame, ignoreMessageShapeGuardsDependency: true, onOutcome: undefined,
    decisions: new Map(), actionDecisions: new Set(), actionOutcomes: new Map(), reminders: new Map() }
}
export function prepareMessageShapeGuards(entries: BoundEntry[], frame: RuleFrame, _preview: boolean, owner: ReturnType<typeof registerMessageShapeGuards> | undefined, context?: AssembleContext) {
  if (owner === undefined || entries.length === 0) return
  const checking = checkingFrame(frame)
  owner.setEnabled(entries.some(entry => actionMatches(entry, checking)), context)
  for (const entry of entries) actionMatches(entry, frame)
}
export function registerMessageShapeGuards(agent: Agent) {
  const owner = {}
  owners.set(agent, owner)
  return { setEnabled(enabled: boolean, context?: AssembleContext) {
    const step = toolStepFor(context, agent)
    if (context?.agent === agent && owners.get(agent) === owner && step?.status === 'pending') step.messageShapeGuards = enabled ? owner : undefined
  }, dispose() { if (owners.get(agent) === owner) owners.delete(agent) } }
}
export function normalizeMessageShapeAssembly<T extends PromptPresentation>(assembly: T, context: AssembleContext, step = toolStepFor(context)): T {
  if ((step?.status !== 'pending' && step?.status !== 'sealed') || step.messageShapeGuards === undefined
    || step.messageShapeGuards !== owners.get(context.agent!) || context.signal?.aborted === true) return assembly
  const invalid = (section: AssembledContext) => typeof section.text !== 'string'
  const badSection = (section: AssembledSection) => section.complete !== true && invalid(section)
  const clear = <S extends AssembledContext>(section: S) => ({ ...section, text: '' })
  const sections = assembly.sections.some(badSection) ? assembly.sections.map(section => badSection(section) ? clear(section) : section) : assembly.sections
  const contexts = assembly.contexts.some(invalid) ? assembly.contexts.map(section => invalid(section) ? clear(section) : section) : assembly.contexts
  return sections === assembly.sections && contexts === assembly.contexts ? assembly : { ...assembly, sections, contexts }
}
