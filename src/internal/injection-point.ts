import { INJECTION_CHANNELS } from '../engine/schema.ts'

export function injectionPoint(layer: string | undefined) {
  if (layer === undefined || !Object.hasOwn(INJECTION_CHANNELS, layer)) {
    throw new TypeError(`inject-text layer ${JSON.stringify(layer)} has no single trigger channel — 该层在工具链上不可注入，请改用 tool-gate / append-context 动作`)
  }
  return INJECTION_CHANNELS[layer]!
}
