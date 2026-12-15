import { Context, symbols, type Fiber } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolResultPruner } from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import type {} from '@deepseek-ai/dsh-repeat-tool-reminder'
import type { AssembleContext } from '@deepseek-ai/dsh-system-prompt'
import type { PostToolDecision } from '@deepseek-ai/dsh-tools'
import { scopeOf, scopeTarget, type Scoped } from '@deepseek-ai/dsh-scope'
import { createRequire } from 'node:module'
import type { Action } from './actions/shared.ts'
import type { CompiledRule, CompiledRuleAction } from './compile/rule-definition.ts'
import type { ReportOutcome } from './host-control-catalog.ts'
import type { BoundEntry } from './runtime/bind-rule.ts'
import { resolveHostPackage } from './host-package.ts'
import { actionMatches, type RuleFrame } from './conditions/evaluation.ts'
import { bindHostDependency } from './conditions/host-dependencies.ts'

type Session = Agent['session']
type FilterScope = Scoped<object> & { [Context.filter](ctx: Context): boolean }
type Prune = ToolResultPruner['pruneSession']
type Predicate = (session: Session) => boolean | undefined
interface PrunerStatus { mounted: boolean; owner?: ToolResultPruner; wrapper?: Prune }
const prunerStates = new WeakMap<ToolResultPruner, { original: Prune; wrapper: Prune; entries: Set<Predicate> }>()

const isRecord = (value: unknown) => value !== null && typeof value === 'object'

export function isRepeatCompactionAction(action: Action | CompiledRuleAction) {
  return action?.kind === 'host-control' && ['repeat-tool-reminder', 'compaction-tool-result-pruner'].includes(action.capability as string)
}

export function validateRepeatCompactionAction(action: Action) {
  if (!isRepeatCompactionAction(action)) throw new TypeError('host-control.capability must be repeat-tool-reminder or compaction-tool-result-pruner')
  if (action.value !== true) throw new TypeError(`${action.capability}.value must be true`)
  if (action.waterfallPosition !== undefined && action.waterfallPosition !== 'default') throw new TypeError(`${action.capability} is prepared before assemble`)
}

export function repeatReminderStatus(agent: Agent | undefined) {
  if (!agent?.ctx?.registry) return { available: false, reason: 'repeat-tool-reminder owner unavailable' }
  const target = scopeTarget(agent, scopeOf(agent.ctx)) as FilterScope
  const filter = target?.[Context.filter]
  const entries = [...agent.ctx.registry.entries()].map(([, runtime]) => runtime)
  const reachable = typeof filter === 'function' && entries.some(runtime => runtime?.name === 'repeat-tool-reminder'
    && [...runtime.fibers ?? []].some(fiber => target[Context.filter](fiber.ctx)))
  return reachable ? { available: true, reason: '' } : { available: false, reason: 'repeat-tool-reminder owner unavailable' }
}

export function bindRepeatCompactionDependencies(rule: CompiledRule, moduleId: string, statusFor: ReturnType<typeof registerRepeatCompaction>['status'], onOutcome: ReportOutcome) {
  const controls = rule.actions.filter(isRepeatCompactionAction).map(action => ({ action,
    dependent: new Set(rule.actions.filter(candidate => action.branchPath.every((part, i) => candidate.branchPath[i] === part)).map(candidate => candidate.id)) }))
  bindHostDependency(rule, 'post-tool', { key: 'repeatCompaction', reportUnavailable: true,
    skip: frame => frame.ignoreRepeatCompactionDependency === true,
    available: (entry, frame) => {
    const applicable = controls.filter(({ dependent }) => dependent.has((entry.ruleActionId ?? entry.id)!))
    if (applicable.length === 0) return true
    if (!frame || !entry) return true
    const controlHit = applicable.some(({ action }) => actionMatches({ rule, action, ruleActionId: action.id, actionWhen: action.actionWhen, bypassRuleWhen: action.bypassRuleWhen }, { ...frame, ignoreRepeatCompactionDependency: true }))
    if (!controlHit) return true
    return applicable.every(({ action }) => {
      const current = statusFor(action, frame.subject?.agent)
      if (current?.available) return true
      try { onOutcome?.({ moduleId, ruleId: rule.id, actionId: action.id, channel: `host:${action.capability}`,
        outcome: 'unavailable', identityOutcome: 'condition-unavailable', reason: current?.reason ?? 'official owner unavailable', definitionRevision: rule.definitionRevision, agentId: frame.subject?.agent?.id }) } catch {}
      return false
    })
  } })
}

export function registerRepeatCompaction(agent: Agent | undefined, ctx: Context, onOutcome: ReportOutcome) {
  const repeatSessions = new Set<Session | undefined>(), prunerBlockedSessions = new Set<Session>()
  let active = true
  const repeatRelease = ctx.on('tools/post-execute', async (exec, _result, next) => {
    const enabled = repeatSessions.has(exec?.agent?.session)
    const decision = await next()
    if (!active || exec?.signal?.aborted || !enabled) return decision
    return filterRepeatReminderDecision(decision, true)
  }, { prepend: true })
  const prunerRelease: (() => void) & { available?(agent: Agent | undefined): boolean } = typeof ctx.inject === 'function'
    ? installPrunerGate(ctx, session => prunerBlockedSessions.has(session) ? false : undefined)
    : () => {}
  const reset = () => { repeatSessions.clear(); prunerBlockedSessions.clear() }
  return {
    status(action: CompiledRuleAction, subject: Agent | undefined) { return action.capability === 'compaction-tool-result-pruner'
      ? { available: prunerRelease.available?.(subject) === true, reason: 'official toolResultPruner unavailable' }
      : repeatReminderStatus(subject) },
    prepare(entries: BoundEntry[], frame: RuleFrame, context?: AssembleContext) {
      const subject = frame.subject?.agent ?? context?.agent ?? agent
      const session = subject?.session
      if (session === undefined) return
      repeatSessions.delete(session); prunerBlockedSessions.delete(session)
      for (const entry of entries) if (entry.rule.enabled !== false && actionMatches(entry, frame)) {
        if (entry.action.capability === 'repeat-tool-reminder') repeatSessions.add(session)
        if (entry.action.capability === 'compaction-tool-result-pruner') {
          if (prunerRelease.available?.(subject) === true) prunerBlockedSessions.add(session)
          else { try { onOutcome?.({ moduleId: entry.sourceModuleId, ruleId: entry.rule.id, actionId: entry.id, channel: 'host:compaction-tool-result-pruner', outcome: 'unavailable', identityOutcome: 'condition-unavailable', reason: 'official toolResultPruner injection unavailable' }) } catch {} }
        }
      }
    },
    reset,
    dispose() { if (!active) return; active = false; repeatRelease?.(); prunerRelease?.(); reset() },
  }
}

export function filterRepeatReminderDecision(decision: PostToolDecision, enabled: boolean) {
  if (!enabled || !isRecord(decision) || !Array.isArray(decision.additionalContexts)) return decision
  const additionalContexts = decision.additionalContexts.filter(message => message?.source?.kind !== 'repeat-tool-reminder')
  return additionalContexts.length === decision.additionalContexts.length
    ? decision
    : { ...decision, additionalContexts }
}

export function installPrunerGate(ctx: Context, ownsSession: Predicate) {
  if (!ctx || typeof ownsSession !== 'function') throw new TypeError('pruner gate requires a context and session predicate')
  let official: typeof ToolResultPruner | undefined
  try { official = createRequire(import.meta.url)(resolveHostPackage('@deepseek-ai/dsh-compaction-tool-result-pruner')).ToolResultPruner } catch {}
  const mounts = new Map<Fiber, { status: PrunerStatus; gate: Fiber }>()
  const sessionAgents = new WeakMap<Session, Agent>()
  let active = true, refreshing = false
  const reachable = (agent: Agent | undefined, fiber: Fiber) => (scopeTarget({}, scopeOf(agent?.ctx ?? ctx)) as FilterScope)[Context.filter](fiber.ctx)
  const live = (fiber: Fiber) => fiber.uid !== null && fiber.state === 2
  const attach = (fiber: Fiber, status: PrunerStatus) => fiber.ctx.inject(['toolResultPruner'], dependent => {
    const owner = (dependent.get('toolResultPruner') as (ToolResultPruner & { [key: symbol]: ToolResultPruner | undefined }) | undefined)?.[symbols.original] ?? dependent.get('toolResultPruner')
    if (!(owner instanceof official!) || typeof owner.pruneSession !== 'function') return () => {}
    status.mounted = true; status.owner = owner
    let state = prunerStates.get(owner)
    if (!state) {
      const original = owner.pruneSession
      const entries = new Set<Predicate>()
      const wrapper: Prune = function (this: ToolResultPruner, ...args) {
        const session = args[0]
        for (const predicate of entries) {
          const decision = predicate(session)
          if (decision !== undefined) return decision ? Reflect.apply(original, this, args) : { pruned: [], charsRemoved: 0 }
        }
        return Reflect.apply(original, this, args)
      }
      state = { original, entries, wrapper }
      status.wrapper = state.wrapper
      owner.pruneSession = state.wrapper
      prunerStates.set(owner, state)
    }
    status.wrapper = state.wrapper
    const predicate = (session: Session) => {
      if (!active || !live(fiber)) return undefined
      const decision = ownsSession(session)
      if (decision === undefined) return undefined
      const agent = sessionAgents.get(session)
      return agent && reachable(agent, fiber) ? decision : undefined
    }
    state.entries.add(predicate)
    return () => {
      state.entries.delete(predicate)
      if (state.entries.size === 0 && owner.pruneSession === state.wrapper) {
        owner.pruneSession = state.original
        prunerStates.delete(owner)
      }
      status.mounted = false; status.owner = undefined; status.wrapper = undefined
    }
  })
  const refresh = () => {
    if (!active || refreshing) return
    refreshing = true
    try {
      const fibers = new Set(official ? [...ctx.registry?.get(official)?.fibers ?? []].filter(live) : [])
      for (const [fiber, mount] of mounts) if (!fibers.has(fiber)) { mount.gate.dispose(); mounts.delete(fiber) }
      for (const fiber of fibers) if (!mounts.has(fiber)) {
        const status = { mounted: false }
        mounts.set(fiber, { status, gate: attach(fiber, status) })
      }
    } finally { refreshing = false }
  }
  const listeners = (['internal/plugin', 'internal/status'] as const).map(event => ctx.on(event, refresh, { global: true }))
  refresh()
  const dispose = () => {
    active = false
    for (const off of listeners) off()
    for (const { gate } of mounts.values()) gate.dispose()
    mounts.clear()
  }
  dispose.available = (agent: Agent | undefined) => {
    refresh()
    if (agent?.session) sessionAgents.set(agent.session, agent)
    return [...mounts].some(([fiber, { status }]) => live(fiber) && reachable(agent, fiber) && status.mounted)
  }
  return dispose
}
