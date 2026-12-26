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
type Control = ReturnType<typeof agentHostControls>[number]
type ControlOwner = ReturnType<NonNullable<Control['create']>>
export interface HostControlStep extends ControlStep {
  readLimits?: ReadLimits
  delegationLimits?: DelegationLimits
}
export type HostControlAgent = ReturnType<typeof createHostControlAgent>

export function createHostControlAgent(records: () => Iterable<ControlRecord>, onOutcome: ReportOutcome, agent: Agent | undefined, ctx: Context, eventFrame: EventFrame) {
  const controls = agentHostControls()
  const dependencies = [...controls].sort((a, b) => a.dependencyOrder - b.dependencyOrder)
  const preparation = [...controls].sort((a, b) => a.prepareOrder - b.prepareOrder)
  const owners = new Map<ControlKey, ControlOwner>()
  const groups = new Map<string, BoundEntry[]>()
  const entries = (key: ControlKey) => groups.get(key) ?? []
  const dispose = () => {
    for (const owner of owners.values()) owner?.dispose()
    owners.clear()
    groups.clear()
  }
  ctx?.effect?.(() => dispose)
  return {
    collect(record: ControlRecord, entry: BoundEntry) {
      const descriptor = hostControlDescriptor(entry.action)?.agent
      if (descriptor === undefined) return false
      if (descriptor.create && (agent || descriptor.contextOwner) && !owners.has(descriptor.key)) {
        owners.set(descriptor.key, descriptor.create(agent, ctx, onOutcome, () => entries(descriptor.key), eventFrame))
      }
      if (!record.hostControls.has(descriptor.key)) record.hostControls.set(descriptor.key, [])
      record.hostControls.get(descriptor.key)!.push(entry)
      return true
    },
    has(record: ControlRecord) { return controls.some(control => control.needsAssembly && record.hostControls.has(control.key)) },
    bind(rule: CompiledRule, moduleId: string) {
      for (const descriptor of dependencies) descriptor.bind(rule, moduleId, () => entries(descriptor.key), onOutcome, owners.get(descriptor.key))
    },
    preflight(frame: () => RuleFrame, position: 'before' | 'after') {
      for (const control of controls) if (control.preflight === position && groups.has(control.key)) {
        control.prepare(entries(control.key), frame(), true, owners.get(control.key))
      }
    },
    prepare(frame: () => RuleFrame, step: ControlStep | null | undefined, context?: AssembleContext) {
      if (!groups.size) return
      const policyFrame = frame()
      for (const { key, prepare, sharedFrame } of preparation) {
        if (!groups.has(key)) continue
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
    reset() {
      groups.clear()
      for (const record of records()) for (const [key, values] of record.hostControls) {
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key)!.push(...values)
      }
      for (const [key, owner] of owners) {
        if (groups.has(key)) owner?.reset?.()
        else {
          owners.delete(key)
          owner?.dispose()
        }
      }
    },
    dispose,
  }
}
