import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Action } from './actions/shared.ts'
import type { CompiledRule, CompiledRuleAction } from './compile/rule-definition.ts'
import type { ReportOutcome } from './host-control-catalog.ts'
import type { RuleOutcomeReport } from './rule-runtime.ts'
import type { BoundEntry } from './runtime/bind-rule.ts'
import { executableToolDefinition, toolStepFor, type ToolStep } from './tool-scope.ts'
import { actionMatches, type Entry, type RuleFrame } from './conditions/evaluation.ts'
import { bindHostDependency } from './conditions/host-dependencies.ts'
import { officialToolLimitOwner, rememberToolLimitProjection, type LimitContext, type ReadOwner } from './official-tool-limit-owners.ts'

const fields = ['maxLineLength', 'maxBytes', 'limit'] as const
const projections = new WeakMap<ToolStep, { owner: ReadOwner; limits: ReadLimits; projection: ToolDefinition }>()
const configFields = { maxLineLength: 'readMaxLineLength', maxBytes: 'readMaxBytes', limit: 'readLimit' } as const
const readConfigFields = [...Object.values(configFields), 'readStreamMinSize'] as const
type Field = typeof fields[number]
export type ReadLimits = Readonly<Partial<Record<Field, number>>>
type ReadEntry = BoundEntry & { action: { value: ReadLimits } }
type ReadFrame = RuleFrame & { readLimitsPlan?: { values: ReadLimits; conflicts: Set<Field> } }
export type ReadConfig = Record<typeof readConfigFields[number], number> & { read?: boolean }
export type ReadFactory = (ctx: Pick<Context, 'fs' | 'emit'> & {
  readonly workingDirectory: unknown
  tools: { register(candidate: ToolDefinition): void }
  systemPrompt: Pick<Context['systemPrompt'], 'getSectionOrder'> & { section(): void }
}, config: ReadConfig) => void

export function validateReadLimits(action: Action) {
  if (action.capability !== 'file-read-limits') throw new TypeError('host-control.capability must be file-read-limits')
  const value = action.value as Record<Field, number>
  if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length === 0
    || Object.keys(value).some(field => !fields.includes(field as Field))) throw new TypeError('file-read-limits.value requires maxLineLength, maxBytes or limit')
  for (const field of fields) if (Object.hasOwn(value, field) && (!Number.isSafeInteger(value[field]) || value[field] < 1)) {
    throw new TypeError(`file-read-limits.${field} must be a positive safe integer`)
  }
  if (action.waterfallPosition !== undefined && action.waterfallPosition !== 'default') throw new TypeError('file-read-limits is prepared before assemble')
}

function readOwner(agent: Agent | undefined, context: LimitContext | undefined) {
  const tools = agent?.ctx?.get('tools')
  const definition = context?.name === 'read' ? context.definition
    : executableToolDefinition(tools, 'read', agent, toolStepFor(context, agent)?.toolStep ?? context?.toolStep)
  const owner = officialToolLimitOwner(definition)
  if (owner?.kind !== 'read' || owner.config.read !== true || typeof owner.apply !== 'function') return undefined
  if (!readConfigFields.every(field => Number.isSafeInteger(owner.config[field]) && owner.config[field] > 0)) return undefined
  return owner.ctx.get('fs') !== undefined && owner.ctx.get('workingDirectory') !== undefined ? owner : undefined
}

export function readLimitsStatus(agent: Agent | undefined, context?: LimitContext, limits?: ReadLimits) {
  try {
    const owner = readOwner(agent, context)
    if (owner === undefined) return { available: false, reason: 'official read registration was not observed or its runtime dependencies are unavailable' }
    if (limits !== undefined && Object.keys(limits).length > 0) {
      const step = toolStepFor(context, agent)
      if (step == null || step.status === 'closed') return { available: false, reason: 'official read tool step is unavailable' }
      readProjection(owner, step, limits)
    }
    return { available: true, reason: '' }
  } catch { return { available: false, reason: 'official read owner dependencies unavailable' } }
}

export function planReadLimits(entries: ReadEntry[], frame: ReadFrame, preview = false) {
  if (!preview && frame.readLimitsPlan !== undefined) return frame.readLimitsPlan
  const checking: RuleFrame = { ...frame, ignoreReadLimitsDependency: true, onOutcome: undefined,
    decisions: new Map(), actionDecisions: new Set(), actionOutcomes: new Map(), reminders: new Map() }
  const selected = entries.filter(entry => actionMatches(entry, checking))
  const conflicts = new Set(fields.filter(field => new Set(selected.filter(entry => entry.action.value[field] !== undefined)
    .map(entry => entry.action.value[field])).size > 1))
  if (preview && conflicts.size > 0) throw new TypeError(`file-read-limits ${[...conflicts].join(', ')} conflict`)
  const values: ReadLimits = conflicts.size === 0 ? Object.assign({}, ...selected.map(entry => entry.action.value)) : {}
  const plan = { values: Object.freeze(values), conflicts }
  if (!preview) frame.readLimitsPlan = plan
  return plan
}

export const isReadLimitsAction = (action: CompiledRuleAction): action is ReadEntry['action'] => action.kind === 'host-control' && action.capability === 'file-read-limits'

export function bindReadLimitsDependencies(rule: CompiledRule, moduleId: string, entries: () => ReadEntry[], onOutcome: ReportOutcome) {
  const controls = rule.actions.filter(isReadLimitsAction).map(action => ({ action,
    dependent: new Set(rule.actions.filter(candidate => action.branchPath.every((part, index) => candidate.branchPath[index] === part)).map(candidate => candidate.id)) }))
  if (controls.length === 0) return
  const available = (entry: Entry, frame: ReadFrame) => {
    if (!controls.some(({ dependent }) => dependent.has((entry.ruleActionId ?? entry.id)!))) return true
    const checking: RuleFrame = { ...frame, ignoreReadLimitsDependency: true, onOutcome: undefined,
      decisions: new Map(), actionDecisions: new Set(), actionOutcomes: new Map(), reminders: new Map() }
    if (!actionMatches(entry, checking)) return true
    return controls.every(({ action, dependent }) => {
      if (!dependent.has((entry.ruleActionId ?? entry.id)!)) return true
      const context = frame.args[frame.channel === 'system-prompt/assemble' ? 1 : 0] as LimitContext | undefined
      const agent = frame.subject?.agent
      const plan = planReadLimits(entries(), frame)
      const status = readLimitsStatus(agent, context, plan.values)
      const conflict = fields.some(field => plan.conflicts.has(field) && action.value[field] !== undefined)
      if (status.available && !conflict) return true
      try { onOutcome?.({ moduleId, ruleId: rule.id, channel: 'host:file-read-limits', outcome: 'unavailable',
        identityOutcome: 'condition-unavailable', definitionRevision: rule.definitionRevision, actionId: action.id, agentId: agent?.id,
        reason: conflict ? `file-read-limits ${[...plan.conflicts].join(', ')} conflict` : status.reason }) } catch {}
      return false
    })
  }
  bindHostDependency(rule, 'before', { key: 'file-read-limits', skip: frame => frame.ignoreReadLimitsDependency,
    available, reportUnavailable: true })
}

export function prepareReadLimits(entries: ReadEntry[], frame: ReadFrame, preview = false) {
  const plan = planReadLimits(entries, frame, preview)
  if (preview) return plan
  if (plan.conflicts.size > 0) throw new TypeError(`file-read-limits ${[...plan.conflicts].join(', ')} conflict`)
  const context = frame.args[1] as LimitContext | undefined
  const status = readLimitsStatus(frame.subject?.agent, context, plan.values)
  const observations = entries.map<RuleOutcomeReport>(entry => {
    const hit = actionMatches(entry, frame)
    const outcome = hit ? 'hit' : frame.actionOutcomes.get(entry) ?? 'miss'
    return { moduleId: entry.sourceModuleId, ruleId: entry.rule.id, channel: 'host:file-read-limits', outcome,
      identityOutcome: hit ? 'matched' : outcome === 'unavailable' ? 'condition-unavailable' : outcome === 'error' ? 'error' : 'condition-miss',
      definitionRevision: entry.rule.definitionRevision, actionId: entry.id, agentId: frame.subject?.agent?.id,
      ...(outcome === 'unavailable' ? { reason: plan.conflicts.size > 0 ? `file-read-limits ${[...plan.conflicts].join(', ')} conflict` : status.reason } : {}) }
  })
  return { values: status.available ? plan.values : Object.freeze({}), observations }
}

export function readLimitsDefinition(definition: ToolDefinition, step: ToolStep | null | undefined) {
  const owner = officialToolLimitOwner(definition)
  const limits = step?.readLimits
  if (owner?.kind !== 'read' || limits === undefined || Object.keys(limits).length === 0) return definition
  return readProjection(owner, step!, limits)
}

function readProjection(owner: ReadOwner, step: ToolStep, limits: ReadLimits) {
  const current = projections.get(step)
  if (current?.owner === owner && fields.every(field => current.limits[field] === limits[field])) return current.projection
  const config = { ...owner.config, readImage: false, write: false, edit: false, applyPatch: false }
  for (const [field, limit] of Object.entries(limits)) config[configFields[field as Field]] = limit
  let captured: ToolDefinition | undefined
  const ctx: Parameters<ReadFactory>[0] = {
    tools: { register(candidate) {
      if (captured !== undefined || candidate.name !== 'read') throw new TypeError('official read factory registered an unexpected tool')
      captured = candidate
    } },
    systemPrompt: { getSectionOrder: name => owner.ctx.systemPrompt.getSectionOrder(name), section() {} },
    get fs() { return owner.ctx.fs },
    get workingDirectory() { return (owner.ctx as Context & { workingDirectory?: unknown }).workingDirectory },
    emit: (...args: unknown[]) => Reflect.apply(owner.ctx.emit, owner.ctx, args),
  }
  owner.apply(ctx, config)
  if (captured === undefined) throw new Error('official read factory did not register a definition')
  const projection: ToolDefinition = { ...captured, execute(args, exec) {
    if (step.status !== 'sealed' || toolStepFor(exec) !== step || readOwner(exec.agent, exec) !== owner) {
      throw new Error('official read step is unavailable')
    }
    return captured!.execute(args, exec)
  } }
  rememberToolLimitProjection(projection, owner)
  projections.set(step, { owner, limits, projection })
  return projection
}
