import { record } from './record.mjs'

export function isFixedRegistration(config, layer) {
  return record(config) && (config.layer ?? layer) === 'system-section'
    && (config.params?.complete === true || config.params?.suppressRuntimeContext === true)
}
