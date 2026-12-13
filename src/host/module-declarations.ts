import type { BridgeEndpointKey } from '../shared/bridge-contract.ts'
import { readModuleDeclaredKeys } from './module-slices.ts'

export const DECLARED_SECTIONS: Partial<Record<BridgeEndpointKey, readonly string[]>> = {
  customTools: ['customTools'],
  moduleVariables: ['variables', 'variablesEnabled'],
  paramOverrides: ['params', 'layerSettings', 'modules', 'capabilities', 'moduleConfigs'],
  rules: ['rules'],
  moduleCapability: ['modules', 'capabilities'],
}

export function moduleDeclarations(dir: string): Set<string> {
  return readModuleDeclaredKeys(dir)
}
