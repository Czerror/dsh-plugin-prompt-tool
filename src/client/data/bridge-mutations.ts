import type { BridgeEndpointKey } from '../../shared/bridge-contract.ts'

const listeners = new Set<() => void>()

export function subscribeConfigurationChanges(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function configurationChanged(endpoint: BridgeEndpointKey, body: unknown): void {
  const request = body !== null && typeof body === 'object' ? body as Record<string, unknown> : {}
  const mutations: Partial<Record<BridgeEndpointKey, () => boolean>> = {
    agentsFile: () => typeof request.content === 'string',
    instructionsPolicy: () => request.policy !== undefined,
    paramOverrides: () => request.overrides !== undefined,
    rules: () => request.validateOnly !== true && (request.createRule !== undefined || request.edits !== undefined || request.activateRuleId !== undefined),
    moduleVariables: () => request.variables !== undefined || request.enabled !== undefined || request.variableGroup !== undefined,
    customTools: () => request.customTools !== undefined,
    importModulePackage: () => request.preview !== true,
    moduleDelete: () => true,
    moduleClone: () => true,
    createPersonalRule: () => true,
    composeModule: () => true,
    moduleDuplicate: () => true,
    moduleName: () => typeof request.name === 'string',
    moduleEnable: () => true,
    moduleConfigOrder: () => Array.isArray(request.move) || Array.isArray(request.entries),
    moduleCapability: () => typeof request.action === 'string',
    memoryKnowledge: () => request.action !== 'status',
  }
  const writes = mutations[endpoint] !== undefined && (request.refreshOnly === true || mutations[endpoint]?.() === true)
  if (writes) for (const listener of listeners) listener()
}
