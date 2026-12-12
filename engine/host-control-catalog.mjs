import { ACTION_EXAMPLES } from './actions/examples.mjs'
import { validateReadLimits, bindReadLimitsDependencies, prepareReadLimits } from './read-limits.mjs'
import { validateDelegationLimits, bindDelegationLimitsDependencies, prepareDelegationLimits } from './delegation-limits.mjs'
import { validateCommandConfine, commandConfineState, installCommandConfine } from './command-confine.mjs'
import { validatePtcDisableNodeApi, ptcDisableNodeApiState, installPtcDisableNodeApi } from './ptc-disable-node-api.mjs'
import { validateRepeatCompactionAction, bindRepeatCompactionDependencies, registerRepeatCompaction } from './repeat-compaction-policy.mjs'
import { validateMessageShapeGuardsAction, bindMessageShapeGuardsDependencies, registerMessageShapeGuards, prepareMessageShapeGuards } from './message-shape-guards.mjs'

const command = { key: 'command', state: commandConfineState, install: installCommandConfine, channel: 'host:command-confine' }
const ptcDisableNodeApi = { key: 'ptcDisableNodeApi', state: ptcDisableNodeApiState, install: installPtcDisableNodeApi, channel: 'host:ptc-disable-node-api' }
const repeatCompaction = { key: 'repeatCompaction', prepareOrder: 3, sharedFrame: true, contextOwner: true, needsAssembly: true,
  create: registerRepeatCompaction, dependencyOrder: 9,
  bind: (rule, moduleId, _entries, onOutcome, owner) => bindRepeatCompactionDependencies(rule, moduleId, (action, agent) => owner.status(action, agent), onOutcome),
  prepare: (entries, frame, _preview, owner, context) => { owner.prepare(entries, frame, context) } }
const readLimits = ACTION_EXAMPLES['host-control']
const catalog = new Map([
  ['command-confine-passthrough', { scope: 'process', value: true, validate: validateCommandConfine, process: command }],
  ['ptc-disable-node-api', { scope: 'process', value: true, default: true, validate: validatePtcDisableNodeApi, process: ptcDisableNodeApi }],
  [readLimits.capability, { scope: 'agent', value: readLimits.value, default: true, validate: validateReadLimits,
    agent: { key: 'readLimits', prepareOrder: 7, needsAssembly: true, preflight: 'before', bind: bindReadLimitsDependencies, prepare: prepareReadLimits, dependencyOrder: 8 } }],
  ['delegation-limits', { scope: 'agent', value: { maxDepth: 10, askTimeout: 300 }, validate: validateDelegationLimits,
    agent: { key: 'delegationLimits', prepareOrder: 8, needsAssembly: true, preflight: 'before', bind: bindDelegationLimitsDependencies, prepare: prepareDelegationLimits, dependencyOrder: 7 } }],
  ...['repeat-tool-reminder', 'compaction-tool-result-pruner'].map(id => [id, { scope: 'agent', value: true, validate: validateRepeatCompactionAction, agent: repeatCompaction }]),
  ['message-shape-guards', { scope: 'agent', value: true, validate: validateMessageShapeGuardsAction,
    agent: { key: 'messageShapeGuards', prepareOrder: 1, sharedFrame: true, needsAssembly: true, dependencyOrder: 1,
      create: registerMessageShapeGuards, prepare: prepareMessageShapeGuards,
      bind: (rule, moduleId, _entries, onOutcome) => bindMessageShapeGuardsDependencies(rule, moduleId, onOutcome) } }],
])

export const hostControlDescriptor = action => action?.kind === 'host-control' ? catalog.get(action.capability) : undefined
export const hostControlEditorMeta = () => Array.from(catalog, ([capability, descriptor]) => ({
  capability, scope: descriptor.scope, channel: descriptor.process?.channel ?? `host:${capability}`,
  value: structuredClone(descriptor.value), default: descriptor.default === true,
}))
export const agentHostControls = () => [...new Set([...catalog.values()].flatMap(descriptor => descriptor.agent === undefined ? [] : [descriptor.agent]))]
export const processHostControls = () => [...new Set([...catalog.values()].flatMap(descriptor => descriptor.process === undefined ? [] : [descriptor.process]))]

export function validateHostControl(action) {
  const descriptor = hostControlDescriptor(action)
  if (descriptor === undefined) throw new TypeError('host-control.capability is unsupported')
  descriptor.validate(action)
}
