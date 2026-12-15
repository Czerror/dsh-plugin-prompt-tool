import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AssembleContext } from '@deepseek-ai/dsh-system-prompt'
import type { CompiledRule } from './compile/rule-definition.ts'
import type { RuleFrame } from './conditions/evaluation.ts'
import type { DelegationLimits } from './delegation-limits.ts'
import type { ReadLimits } from './read-limits.ts'
import type { RuleOutcomeReport } from './rule-runtime.ts'
import type { BoundEntry } from './runtime/bind-rule.ts'
import { agentHostControls, hostControlDescriptor, type ControlKey, type EventFrame, type ReportOutcome } from './host-control-catalog.ts'

interface ControlRecord { hostControls: Map<string, BoundEntry[]> }
type ControlStep = Partial<Record<ControlKey, object>> & Partial<Record<`${ControlKey}Observations`, RuleOutcomeReport[]>>
export interface HostControlStep extends ControlStep {
  readLimits?: ReadLimits
  delegationLimits?: DelegationLimits
}
export type HostControlAgent = ReturnType<typeof createHostControlAgent>

export function createHostControlAgent(records: () => Iterable<ControlRecord>, onOutcome: ReportOutcome, agent: Agent | undefined, ctx: Context, eventFrame: EventFrame) {
  const controls = agentHostControls()
  const dependencies = [...controls].sort((a, b) => a.dependencyOrder - b.dependencyOrder)
  const preparation = controls.filter(control => control.prepareOrder !== undefined).sort((a, b) => a.prepareOrder - b.prepareOrder)
  const entries = (key: ControlKey) => [...records()].flatMap(record => record.hostControls.get(key) ?? [])
  const owners = new Map(controls.filter(control => control.create !== undefined).map(control => {
    const owner = agent === undefined && !control.contextOwner ? undefined : control.create!(agent, ctx, onOutcome, () => entries(control.key), eventFrame)
    if (control.contextOwner && typeof ctx?.effect === 'function') ctx.effect(() => () => owner?.dispose())
    return [control.key, owner]
  }))
  return {
    collect(record: ControlRecord, entry: BoundEntry) {
      const descriptor = hostControlDescriptor(entry.action)?.agent
      if (descriptor === undefined) return false
      if (!record.hostControls.has(descriptor.key)) record.hostControls.set(descriptor.key, [])
      record.hostControls.get(descriptor.key)!.push(entry)
      return true
    },
    has(record: ControlRecord) { return controls.some(control => control.needsAssembly && record.hostControls.has(control.key)) },
    bind(rule: CompiledRule, moduleId: string) {
      for (const descriptor of dependencies) descriptor.bind?.(rule, moduleId, () => entries(descriptor.key), onOutcome, owners.get(descriptor.key))
    },
    preflight(frame: () => RuleFrame, position: 'before' | 'after') {
      for (const control of controls) if (control.preflight === position) {
        control.prepare(entries(control.key), frame(), true, owners.get(control.key))
      }
    },
    prepare(frame: () => RuleFrame, step: ControlStep | null | undefined, context?: AssembleContext) {
      const policyFrame = frame()
      for (const { key, prepare, requiresStep, sharedFrame } of preparation) {
        if (requiresStep && step == null) continue
        const plan = prepare(entries(key), sharedFrame ? policyFrame : frame(), false, owners.get(key), context)
        if (plan === undefined) continue
        if (step != null) { step[key] = plan.values; step[`${key}Observations`] = plan.observations }
      }
    },
    observe(step: ControlStep | null | undefined) {
      for (const { key } of controls) for (const observation of step?.[`${key}Observations`] ?? []) {
        try { onOutcome?.(observation) } catch {}
      }
    },
    reset() { for (const owner of owners.values()) owner?.reset?.() },
    dispose() { for (const owner of owners.values()) owner?.dispose() },
  }
}
