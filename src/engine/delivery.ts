import { boundContextSummary } from '@deepseek-ai/dsh-llm'
import { visibleMessages, type DeliverySource, type Message, type EventRecord } from '../internal/history-view.ts'
export { visibleMessages, eventMessage } from '../internal/history-view.ts'
import type { PromptConfig, PromptMessage } from './compile/prompt-config.ts'
import { record } from './registry/definitions.ts'

interface Session {
  id?: string
  inheritedEventCount?: number
  surface?: { nodes: readonly number[]; deriveEventMessage?(event: EventRecord): Message | undefined }
}
type Config = Record<string, unknown>

export const PROMPT_SOURCE = 'prompt-tool'

export interface RuleDelivery {
  moduleId?: string
  ruleId: string
  actionId?: string
}

export interface RuleNotice { summary: string; source: RuleDelivery }

export function deliveryOf(config: PromptConfig): RuleDelivery {
  return {
    ...(config.sourceModuleId && { moduleId: config.sourceModuleId }),
    ruleId: config.ruleId ?? config.id,
    ...(config.deliveryActionId && { actionId: config.deliveryActionId }),
  }
}

export function pluginIdentityOf(source: unknown) {
  if (!record(source)) return
  if (typeof source.plugin === 'string' && source.plugin.length > 0) return source.plugin
  return pluginOwner(source.kind) ?? (source.kind === PROMPT_SOURCE && typeof source.ruleId === 'string' ? source.ruleId : undefined)
}

export function notice(summary: string) {
  return { form: 'notice' as const, summary: boundContextSummary(summary.trim().replace(/\s+/g, ' ')) }
}

export function ruleLabel(moduleName: string | undefined, ruleName: string) {
  return moduleName && moduleName !== ruleName ? `${moduleName} / ${ruleName}` : ruleName
}

export function ruleSummary(config: PromptConfig) {
  const label = config.rule?.name?.trim() || (config.name !== config.id && config.name.trim()) || config.ruleId || '规则提示'
  return config.summary.trim() || ruleLabel(config.rule?.moduleName || config.sourceModuleId, label)
}

export function identityStampOf(config: PromptConfig, source?: PromptMessage['source']) {
  const kind = source?.kind ?? config.sourceKind ?? PROMPT_SOURCE
  const plugin = typeof source?.plugin === 'string' && source.plugin || config.identity?.value
    || (config.sourceKind || config.templatePatch?.source?.kind ? config.id : undefined)
  return { kind, ...deliveryOf(config), ...(plugin && pluginOwner(kind) !== plugin && { plugin }) }
}

export function identityHit(source: DeliverySource | undefined, config: Config) {
  return source?.ruleId === (config.ruleId ?? config.id) && source?.moduleId === config.sourceModuleId
    && source?.actionId === config.deliveryActionId
}

export function injectedMessage(config: Config, session: Session, messages = visibleMessages(session)) {
  return messages.find(({ message, seq }) => identityHit(message.source, config)
    && (!config.linkedDelivery || seq >= (session.inheritedEventCount ?? 0)))?.message
}

export function textRegistrationName(config: Config, field: string) {
  const explicit = record(config.params) ? config.params[field] : undefined
  if (typeof explicit === 'string' && explicit.length > 0) return explicit
  if (config.sourceModuleId === undefined) return config.id as string
  if (field === 'sectionName') return `prompt-tool:section:${config.sourceModuleId}:${config.id}`
  return `prompt-tool:${String(config.sequence).padStart(16, '0')}:${config.sourceModuleId}:${config.id}`
}

export function findActionDelivery(session: Session, config: Config | undefined, messages = visibleMessages(session)) {
  if (config === undefined || session?.id === undefined) return undefined
  return messages.findLast(entry => {
    if (entry.seq < (session.inheritedEventCount ?? 0)) return false
    const source = entry.message.source
    return config.layer === 'runtime-context'
      ? source?.kind === 'runtime-context' && source.form === 'snapshot'
        && source.sections?.some(section => section.name === textRegistrationName(config, 'contextName') && typeof section.text === 'string' && section.text.length > 0)
      : identityHit(source, config)
  })
}

const PLUGIN_KIND_PREFIX = 'plugin:'

export const pluginKind = (owner: string) => `${PLUGIN_KIND_PREFIX}${owner}` as const

export const pluginOwner = (kind: unknown) => typeof kind === 'string' && kind.startsWith(PLUGIN_KIND_PREFIX)
  ? kind.slice(PLUGIN_KIND_PREFIX.length)
  : undefined

export const isPluginKind = (kind: unknown) => kind === PROMPT_SOURCE || kind === 'plugin'
  || (typeof kind === 'string' && kind.startsWith(PLUGIN_KIND_PREFIX))
