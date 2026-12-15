import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AssembleContext } from '@deepseek-ai/dsh-system-prompt'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Action } from './actions/shared.ts'
import type { CompiledRule, CompiledRuleAction } from './compile/rule-definition.ts'
import type { ReportOutcome } from './host-control-catalog.ts'
import type { RuleOutcomeReport } from './rule-runtime.ts'
import type { BoundEntry } from './runtime/bind-rule.ts'
import { executableToolDefinition, toolStepFor, type ToolStep } from './tool-scope.ts'
import { actionMatches, type Entry, type RuleFrame } from './conditions/evaluation.ts'
import { bindHostDependency } from './conditions/host-dependencies.ts'
import { officialToolLimitOwner, rememberToolLimitProjection, withOfficialDepth, type LimitContext } from './official-tool-limit-owners.ts'

const fields = ['maxDepth', 'askTimeout'] as const
type Field = typeof fields[number]
export type DelegationLimits = Readonly<Partial<Record<Field, number>>>
type DelegationEntry = BoundEntry & { action: { value: DelegationLimits } }
type DelegationFrame = RuleFrame & { delegationLimitsPlan?: { values: DelegationLimits; conflicts: Set<Field> } }

export function validateDelegationLimits(action: Action) {
  if (action.capability !== 'delegation-limits') throw new TypeError('host-control.capability must be delegation-limits')
  const value = action.value as Record<Field, number>
  if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length === 0
    || Object.keys(value).some(field => !fields.includes(field as Field))) throw new TypeError('delegation-limits.value requires maxDepth or askTimeout')
  if (Object.hasOwn(value, 'maxDepth') && (!Number.isSafeInteger(value.maxDepth) || value.maxDepth < 0)) throw new TypeError('delegation-limits.maxDepth must be a non-negative safe integer')
  if (Object.hasOwn(value, 'askTimeout') && (!Number.isInteger(value.askTimeout) || value.askTimeout < 1 || value.askTimeout > 2147483)) throw new TypeError('delegation-limits.askTimeout must be an integer from 1 to 2147483 seconds')
  if (action.waterfallPosition !== undefined && action.waterfallPosition !== 'default') throw new TypeError('delegation-limits is prepared before assemble')
}

function delegationOwner(agent: Agent | undefined, context: LimitContext | undefined, field: Field) {
  const name = field === 'maxDepth' ? 'subagent' : 'ask_user_question'
  const tools = agent?.ctx?.get('tools')
  const definition = context?.name === name ? context.definition
    : executableToolDefinition(tools, name, agent, toolStepFor(context, agent)?.toolStep ?? context?.toolStep)
  const owner = officialToolLimitOwner(definition)
  if (owner?.kind !== field) return undefined
  if (field === 'askTimeout') {
    const questions: { askTimed?: unknown } | undefined = owner.ctx.get('userQuestions')
    return typeof questions?.askTimed === 'function' ? owner : undefined
  }
  const subagents = owner.ctx.get('subagents')
  return typeof subagents?.resolveMaxDepth === 'function' && subagents.getProvider('spawn')?.capabilities?.depthLimit === true ? owner : undefined
}

export function delegationLimitsStatus(agent: Agent | undefined, context: LimitContext | undefined, field: Field) {
  try {
    const available = delegationOwner(agent, context, field) !== undefined
    return { available, reason: available ? '' : 'official delegation registration was not observed or its runtime dependencies are unavailable' }
  } catch { return { available: false, reason: 'official delegation owner dependencies unavailable' } }
}

export const isDelegationLimitsAction = (action: CompiledRuleAction): action is DelegationEntry['action'] => action.kind === 'host-control' && action.capability === 'delegation-limits'

export function delegationLimitsDefinition(definition: ToolDefinition, step: ToolStep | null | undefined) {
  const owner = officialToolLimitOwner(definition)
  if (owner === undefined || typeof definition.description !== 'string') return definition
  const field = owner.kind as Field
  const value = step?.delegationLimits?.[field]
  if (value === undefined) return definition
  const note = owner.kind === 'maxDepth'
    ? `Current rule default depth: ${value}, only when the official spawn configuration omits maxDepth; explicit values and provider-managed remain unchanged.`
    : `Current rule wait cap: ${value} seconds for timeout=-1 only; omitted timeout and finite timeout keep their original behavior.`
  const projection: ToolDefinition = { ...definition, description: `${definition.description}\n\n${note}`, execute(args, exec) {
    const original = () => definition.execute(args, exec)
    if (step!.status !== 'sealed' || toolStepFor(exec) !== step || delegationOwner(exec.agent, exec, field) !== owner) return original()
    exec.signal.throwIfAborted()
    if (owner.kind === 'maxDepth') return withOfficialDepth(owner, value, original)
    const question = args as { timeout?: unknown }
    return question.timeout === -1 ? definition.execute({ ...question, timeout: value }, exec) : original()
  } }
  rememberToolLimitProjection(projection, owner)
  return projection
}

export function withDelegationDepthContext<T>(context: AssembleContext, step: ToolStep | null | undefined, run: () => T): T {
  const value = step?.delegationLimits?.maxDepth
  if (value === undefined || step!.status === 'closed') return run()
  const owner = delegationOwner(context.agent, context, 'maxDepth')
  return owner === undefined ? run() : withOfficialDepth(owner, value, run)
}

export function planDelegationLimits(entries: DelegationEntry[], frame: DelegationFrame, preview = false) {
  if (!preview && frame.delegationLimitsPlan !== undefined) return frame.delegationLimitsPlan
  const checking: RuleFrame = { ...frame, ignoreDelegationLimitsDependency: true, onOutcome: undefined,
    decisions: new Map(), actionDecisions: new Set(), actionOutcomes: new Map(), reminders: new Map() }
  const selected = entries.filter(entry => actionMatches(entry, checking))
  const conflicts = new Set(fields.filter(field => new Set(selected.filter(entry => entry.action.value[field] !== undefined)
    .map(entry => entry.action.value[field])).size > 1))
  if (preview && conflicts.size > 0) throw new TypeError(`delegation-limits ${[...conflicts].join(', ')} conflict`)
  const values: Partial<Record<Field, number>> = Object.assign({}, ...selected.map(entry => entry.action.value))
  for (const field of conflicts) delete values[field]
  const plan = { values: Object.freeze(values), conflicts }
  if (!preview) frame.delegationLimitsPlan = plan
  return plan
}

export function prepareDelegationLimits(entries: DelegationEntry[], frame: DelegationFrame, preview = false) {
  const plan = planDelegationLimits(entries, frame, preview)
  if (plan.conflicts.size > 0) throw new TypeError(`delegation-limits ${[...plan.conflicts].join(', ')} conflict`)
  if (preview) return plan
  const context = frame.args[1] as LimitContext | undefined
  const agent = frame.subject?.agent
  const statuses = Object.fromEntries(fields.map(field => [field, delegationLimitsStatus(agent, context, field)]))
  const values = Object.fromEntries(Object.entries(plan.values).filter(([field]) => statuses[field]!.available))
  const observations = entries.map<RuleOutcomeReport>(entry => {
    const hit = actionMatches(entry, frame)
    const blocked = fields.filter(field => entry.action.value[field] !== undefined && (plan.conflicts.has(field) || !statuses[field]!.available))
    const outcome = hit && blocked.length > 0 ? 'unavailable' : hit ? 'hit' : frame.actionOutcomes.get(entry) ?? 'miss'
    return { moduleId: entry.sourceModuleId, ruleId: entry.rule.id, channel: 'host:delegation-limits', outcome,
      identityOutcome: outcome === 'hit' ? 'matched' : outcome === 'unavailable' ? 'condition-unavailable' : outcome === 'error' ? 'error' : 'condition-miss',
      definitionRevision: entry.rule.definitionRevision, actionId: entry.id, agentId: agent?.id,
      ...(outcome === 'unavailable' ? { reason: blocked.map(field => plan.conflicts.has(field) ? `delegation-limits ${field} conflict` : statuses[field]!.reason).join('; ') } : {}) }
  })
  return { values: Object.freeze(values), observations }
}

export function bindDelegationLimitsDependencies(rule: CompiledRule, moduleId: string, entries: () => DelegationEntry[], onOutcome: ReportOutcome) {
  const controls = rule.actions.filter(isDelegationLimitsAction).map(action => ({ action,
    dependent: new Set(rule.actions.filter(candidate => action.branchPath.every((part, index) => candidate.branchPath[index] === part)).map(candidate => candidate.id)) }))
  if (controls.length === 0) return
  const available = (entry: Entry, frame: DelegationFrame) => {
    if (!controls.some(({ dependent }) => dependent.has((entry.ruleActionId ?? entry.id)!))) return true
    const checking: RuleFrame = { ...frame, ignoreDelegationLimitsDependency: true, onOutcome: undefined,
      decisions: new Map(), actionDecisions: new Set(), actionOutcomes: new Map(), reminders: new Map() }
    if (!actionMatches(entry, checking)) return true
    return controls.every(({ action, dependent }) => {
      if (!dependent.has((entry.ruleActionId ?? entry.id)!)) return true
      const context = frame.args[frame.channel === 'system-prompt/assemble' ? 1 : 0] as LimitContext | undefined
      const agent = frame.subject?.agent
      const plan = planDelegationLimits(entries(), frame)
      const reasons = fields.filter(field => action.value[field] !== undefined).flatMap(field => {
        if (plan.conflicts.has(field)) return [`delegation-limits ${field} conflict`]
        const status = delegationLimitsStatus(agent, context, field)
        return status.available ? [] : [status.reason]
      })
      if (reasons.length === 0) return true
      try { onOutcome?.({ moduleId, ruleId: rule.id, channel: 'host:delegation-limits', outcome: 'unavailable',
        identityOutcome: 'condition-unavailable', definitionRevision: rule.definitionRevision, actionId: action.id,
        agentId: agent?.id, reason: reasons.join('; ') }) } catch {}
      return false
    })
  }
  bindHostDependency(rule, 'before', { key: 'delegation-limits', skip: frame => frame.ignoreDelegationLimitsDependency,
    available, reportUnavailable: true })
}
