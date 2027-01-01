import { type ConfigField, bool, defineConfig, enumOf, int, passthrough, stringList, text } from '../fields.ts'
import { MAX_ASSISTED_INPUT_TARGET } from '../../shared/rules.ts'

export type { ConfigField as PluginField } from '../fields.ts'
export const TOOL_PRESENTATION_MODES = Object.freeze(['native', 'ptc'])
export const DEFAULT_SELF_BUDGET_BYTES = 4096

const bounded = (fallback: number, min: number, max: number): ConfigField<number> => ({
  kind: 'int',
  parse(value = fallback, plugin, field) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new TypeError(`${plugin}: ${field} must be an integer from ${min} to ${max}`)
    return value
  },
})
export const legacyAssistedLimits = {
  assistedSessionTokens: bounded(32768, 1, 32768),
  assistedSessionMs: bounded(120000, 1, 120000),
  assistedBacklogTurns: bounded(3, 1, 3),
}

const memoryMaintenanceOptions = defineConfig({
  enabled: bool({ default: false }), intervalMs: bounded(60000, 1000, 2147483647),
  wake: bool({ default: false }), audience: enumOf(['all', 'main', 'subagent'], { default: 'all' }),
  budgetBytes: bounded(DEFAULT_SELF_BUDGET_BYTES, 1024, 65536),
  assistedInputTarget: bounded(4096, 1, MAX_ASSISTED_INPUT_TARGET),
  assistedOutputTokens: bounded(1024, 1, 1024),
  assistedTimeoutMs: bounded(20000, 1, 20000),
  ...legacyAssistedLimits,
  pressureThresholds: passthrough((value, plugin, field) => {
    if (value === undefined) return undefined
    if (!Array.isArray(value) || value.length !== 3 || value.some((ratio, index) => typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio <= 0 || ratio >= 1 || index > 0 && ratio <= value[index - 1])) throw new TypeError(`${plugin}: ${field} must be three increasing ratios between 0 and 1`)
    return [...value]
  }),
})

const recoveryLimit = bounded(0, 0, 1000)

const generationRecoveryOptions = defineConfig({
  enabled: bool({ default: false }),
  audience: enumOf(['all', 'main', 'subagent'], { default: 'all' }),
  textRepeatChars: int({ min: 3, default: 4096 }),
  reasoningRepeatChars: int({ min: 3, default: 8192 }),
  silentReasoningChars: int({ min: 0, default: 0 }),
  lineRepeatChars: int({ min: 0, default: 0 }),
  crossCallRepeatChars: int({ min: 0, default: 0 }),
  recoverEmpty: bool({ default: false }),
  mainRecoveryLimit: recoveryLimit,
  subagentRecoveryLimit: recoveryLimit,
  maintenanceCompression: bool({ default: false }),
  maxCycleChars: bounded(256, 1, 1024),
})

const retrievalOptions = defineConfig({
  enabled: bool({ default: false }),
  paths: stringList({ default: () => [], allowEmpty: true, dedupe: true }),
  sessions: stringList({ default: () => [], allowEmpty: true, dedupe: true }),
  synonymsFile: text({ default: undefined, allowEmpty: false }),
})

const bashPathField: ConfigField<string | undefined> = {
  kind: 'passthrough',
  parse: (value) => (typeof value === 'string' && value.length > 0 ? value : undefined),
}

const toolGitBashOptions = defineConfig({
  enabled: bool({ default: false }),
  bashPath: bashPathField,
  timeoutMs: int({ min: 1, required: true }),
  maxOutputBytes: int({ min: 1, required: true }),
})

const contracts = {
  'memory-maintenance': memoryMaintenanceOptions,
  'generation-recovery': generationRecoveryOptions,
  'retrieval': retrievalOptions,
  'tool-git-bash': toolGitBashOptions,
}

export const pluginContracts: Readonly<typeof contracts & Record<string, ReturnType<typeof defineConfig>>> = contracts
