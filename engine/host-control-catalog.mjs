import { indexDefinitions } from '#rule-engine/registry/definitions'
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
const catalog = indexDefinitions('宿主控制', [
  ['command-confine-passthrough', { scope: 'process', value: true, validate: validateCommandConfine, process: command }],
  ['ptc-disable-node-api', { scope: 'process', value: true, default: true, validate: validatePtcDisableNodeApi, process: ptcDisableNodeApi }],
  ['file-read-limits', { scope: 'agent', value: { maxLineLength: 10000, maxBytes: 1048576, limit: 20000 }, default: true, validate: validateReadLimits,
    agent: { key: 'readLimits', prepareOrder: 7, needsAssembly: true, preflight: 'before', bind: bindReadLimitsDependencies, prepare: prepareReadLimits, dependencyOrder: 8 } }],
  ['delegation-limits', { scope: 'agent', value: { maxDepth: 10, askTimeout: 300 }, validate: validateDelegationLimits,
    agent: { key: 'delegationLimits', prepareOrder: 8, needsAssembly: true, preflight: 'before', bind: bindDelegationLimitsDependencies, prepare: prepareDelegationLimits, dependencyOrder: 7 } }],
  ...['repeat-tool-reminder', 'compaction-tool-result-pruner'].map(id => [id, { scope: 'agent', value: true, validate: validateRepeatCompactionAction, agent: repeatCompaction }]),
  ['message-shape-guards', { scope: 'agent', value: true, validate: validateMessageShapeGuardsAction,
    agent: { key: 'messageShapeGuards', prepareOrder: 1, sharedFrame: true, needsAssembly: true, dependencyOrder: 1,
      create: registerMessageShapeGuards, prepare: prepareMessageShapeGuards,
      bind: (rule, moduleId, _entries, onOutcome) => bindMessageShapeGuardsDependencies(rule, moduleId, onOutcome) } }],
])

export const hostControlDescriptor = action => action?.kind === 'host-control' ? catalog[action.capability] : undefined
export const hostControlEditorMeta = () => Array.from(Object.entries(catalog), ([capability, descriptor]) => ({
  capability, scope: descriptor.scope, channel: descriptor.process?.channel ?? `host:${capability}`,
  value: structuredClone(descriptor.value), default: descriptor.default === true,
}))
export const agentHostControls = () => [...new Set(Object.values(catalog).flatMap(descriptor => descriptor.agent === undefined ? [] : [descriptor.agent]))]
export const processHostControls = () => [...new Set(Object.values(catalog).flatMap(descriptor => descriptor.process === undefined ? [] : [descriptor.process]))]

export function validateHostControl(action) {
  const descriptor = hostControlDescriptor(action)
  if (descriptor === undefined) throw new TypeError('host-control.capability is unsupported')
  descriptor.validate(action)
}
