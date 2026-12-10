import { EMPTY_FIELDS, type Fields } from './prompt-tool-fields.ts'
import { PROMPT_TOOL_NS } from '../../shared/namespace.ts'
import type { BridgeResponse } from '../../shared/bridge-contract.ts'

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

const readString = (source: Record<string, unknown>, key: string): string | undefined => {
  const value = source[key]
  return typeof value === 'string' ? value : undefined
}

const readBoolean = (source: Record<string, unknown>, key: string, fallback: boolean): boolean => {
  const value = source[key]
  return typeof value === 'boolean' ? value : fallback
}

export function fieldsFromView(res: BridgeResponse<'bootstrap'>): Fields {
  const ns = res.ok ? res.value : undefined
  const value = asRecord(ns?.value)
  const base = asRecord(ns?.base)
  const next: Fields = {
    ...EMPTY_FIELDS,
    promptText: readString(value, 'promptText') ?? readString(base, 'promptText') ?? '',
    promptPath: readString(value, 'promptPath') ?? readString(base, 'promptPath') ?? '',
    agentsText: readString(value, 'agentsText') ?? readString(base, 'agentsText') ?? '',
    agentsPath: readString(value, 'agentsPath') ?? readString(base, 'agentsPath') ?? '',
    modulesEnabled: readBoolean(value, 'modulesEnabled', readBoolean(base, 'modulesEnabled', true)),
  }
  return next
}
export function bridgeViewFromBoot(boot: BridgeResponse<'bootstrap'>): BridgeResponse<'bootstrap'> {
  if (!boot.ok) return boot
  return {
    ...boot,
    value: {
      ns: PROMPT_TOOL_NS,
      value: boot.value.value,
      base: boot.value.base,
      revision: boot.value.revision,
    },
  }
}
