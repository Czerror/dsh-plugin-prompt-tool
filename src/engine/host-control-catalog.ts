import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AssembleContext } from '@deepseek-ai/dsh-system-prompt'
import type { Action } from './actions/shared.ts'
import type { CompiledRule } from './compile/rule-definition.ts'
import type { RuleFrame } from './conditions/evaluation.ts'
import type { ProcessAction } from './host-control-process.ts'
import type { MountRuleSourcesOptions, RuleOutcomeReport } from './rule-runtime.ts'
import type { BoundEntry } from './runtime/bind-rule.ts'
import { indexDefinitions } from './registry/definitions.ts'
import { isClientHook } from '../shared/client-hooks.ts'
import { validateReadLimits, bindReadLimitsDependencies, prepareReadLimits } from './read-limits.ts'
import { validateDelegationLimits, bindDelegationLimitsDependencies, prepareDelegationLimits } from './delegation-limits.ts'
import { validateCommandConfine, commandConfineState, installCommandConfine } from './command-confine.ts'
import { validatePtcDisableNodeApi, ptcDisableNodeApiState, installPtcDisableNodeApi } from './ptc-disable-node-api.ts'
import { validateRepeatCompactionAction, bindRepeatCompactionDependencies, registerRepeatCompaction } from './repeat-compaction-policy.ts'
import { validateMessageShapeGuardsAction, bindMessageShapeGuardsDependencies, registerMessageShapeGuards, prepareMessageShapeGuards } from './message-shape-guards.ts'

export type ControlKey = 'readLimits' | 'delegationLimits' | 'repeatCompaction' | 'messageShapeGuards'
export type ReportOutcome = MountRuleSourcesOptions['onOutcome']
export type EventFrame = (channel: string, args: readonly unknown[]) => RuleFrame
export interface ProcessControl {
  key: string
  channel: string
  state: {
    replace(id: string, actions: readonly ProcessAction[]): () => void
    status(capability: unknown): { available: boolean; reason: string }
  }
  install(ctx: Context): Promise<() => Promise<void>>
}
interface AgentControl<Owner = { dispose(): void; reset?(): void } | undefined> {
  key: ControlKey
  prepareOrder: number
  dependencyOrder: number
  needsAssembly: boolean
  sharedFrame?: boolean
  requiresStep?: boolean
  contextOwner?: boolean
  preflight?: 'before' | 'after'
  create?(agent: Agent | undefined, ctx: Context, report: ReportOutcome, entries: () => BoundEntry[], frame: EventFrame): Owner
  bind(rule: CompiledRule, moduleId: string, entries: () => BoundEntry[], report: ReportOutcome, owner: Owner): void
  prepare(entries: BoundEntry[], frame: RuleFrame, preview: boolean, owner: Owner, context?: AssembleContext):
    { values: object; observations?: RuleOutcomeReport[] } | void
}
type Descriptor = { value: unknown; default?: boolean; fixed?: boolean; validate(action: Action): void } & (
  | { scope: 'process'; process: ProcessControl | { channel: string }; agent?: never }
  | { scope: 'agent'; process?: never; agent: AgentControl }
)

const command: ProcessControl = { key: 'command', state: commandConfineState, install: installCommandConfine, channel: 'host:command-confine' }
const ptcDisableNodeApi: ProcessControl = { key: 'ptcDisableNodeApi', state: ptcDisableNodeApiState, install: installPtcDisableNodeApi, channel: 'host:ptc-disable-node-api' }
const repeatCompaction: AgentControl<ReturnType<typeof registerRepeatCompaction>> = { key: 'repeatCompaction', prepareOrder: 3, sharedFrame: true, contextOwner: true, needsAssembly: true,
  create: registerRepeatCompaction, dependencyOrder: 9,
  bind: (rule, moduleId, _entries, onOutcome, owner) => bindRepeatCompactionDependencies(rule, moduleId, (action, agent) => owner.status(action, agent), onOutcome),
  prepare: (entries, frame, _preview, owner, context) => { owner.prepare(entries, frame, context) } }
function hook(channel: string, value: unknown): [string, Descriptor] {
  return [channel, { scope: 'process', process: { channel }, value, fixed: value === true,
    validate(action) {
      const valid = channel === 'llm/models-updated' ? action.value === true : isClientHook({ capability: channel, value: action.value })
      if (!valid || action.waterfallPosition !== undefined && action.waterfallPosition !== 'default') {
        throw new TypeError(`host-control ${channel}: invalid value or waterfall position`)
      }
    },
  }]
}

const catalog = indexDefinitions<Descriptor>('宿主控制', [
  hook('llm/models-updated', true),
  hook('command/executed', true),
  hook('tool.call.annotation', { toolName: 'read', label: '读取' }),
  hook('permission.confirmation.content', { preset: 'custom', text: '请核对授权范围' }),
  ['command-confine-passthrough', { scope: 'process', value: true, validate: validateCommandConfine, process: command }],
  ['ptc-disable-node-api', { scope: 'process', value: true, default: true, validate: validatePtcDisableNodeApi, process: ptcDisableNodeApi }],
  ['file-read-limits', { scope: 'agent', value: { maxLineLength: 10000, maxBytes: 1048576, limit: 20000 }, default: true, validate: validateReadLimits,
    agent: { key: 'readLimits', prepareOrder: 7, needsAssembly: true, preflight: 'before', bind: bindReadLimitsDependencies, prepare: prepareReadLimits, dependencyOrder: 8 } }],
  ['delegation-limits', { scope: 'agent', value: { maxDepth: 10, askTimeout: 300 }, validate: validateDelegationLimits,
    agent: { key: 'delegationLimits', prepareOrder: 8, needsAssembly: true, preflight: 'before', bind: bindDelegationLimitsDependencies, prepare: prepareDelegationLimits, dependencyOrder: 7 } }],
  ...['repeat-tool-reminder', 'compaction-tool-result-pruner'].map(id => [id, { scope: 'agent', value: true, validate: validateRepeatCompactionAction, agent: repeatCompaction }] as const),
  ['message-shape-guards', { scope: 'agent', value: true, validate: validateMessageShapeGuardsAction,
    agent: { key: 'messageShapeGuards', prepareOrder: 1, sharedFrame: true, needsAssembly: true, dependencyOrder: 1,
      create: registerMessageShapeGuards, prepare: prepareMessageShapeGuards,
      bind: (rule, moduleId, _entries, onOutcome) => bindMessageShapeGuardsDependencies(rule, moduleId, onOutcome) } }],
])

export const hostControlDescriptor = (action: Record<string, unknown>) => action?.kind === 'host-control' && typeof action.capability === 'string'
  ? catalog[action.capability] : undefined
export const hostControlEditorMeta = () => Array.from(Object.entries(catalog), ([capability, descriptor]) => ({
  capability, scope: descriptor.scope, channel: descriptor.process?.channel ?? `host:${capability}`,
  value: structuredClone(descriptor.value), default: descriptor.default === true, ...(descriptor.fixed ? { fixed: true } : {}),
}))
export const agentHostControls = () => [...new Set(Object.values(catalog).flatMap(descriptor => descriptor.agent === undefined ? [] : [descriptor.agent]))]
export const processHostControls = () => [...new Set(Object.values(catalog).flatMap(({ process }) => process && 'state' in process ? [process] : []))]

export function validateHostControl(action: Action) {
  const descriptor = hostControlDescriptor(action)
  if (descriptor === undefined) throw new TypeError('host-control.capability is unsupported')
  descriptor.validate(action)
}
