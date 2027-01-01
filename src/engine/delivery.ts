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

export function moduleIdOf(value: unknown, field: string) {
  const id = record(value) ? value[field] : undefined
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

export const moduleOf = (source: unknown) => moduleIdOf(source, 'moduleId')
export const identityOf = (config: Config): string => config.mergeMode === 'merged' ? `merged:${config.position}` : (config.identity as { value: string }).value

export function pluginIdentityOf(source: unknown) {
  if (!record(source)) return
  if (typeof source.plugin === 'string' && source.plugin.length > 0) return source.plugin
  return pluginOwner(source.kind)
}

export function dedupeIdentityOf(source: DeliverySource | undefined) {
  return typeof source?.dedupeKey === 'string' ? source.dedupeKey : pluginIdentityOf(source)
}

export function notice(summary: string) {
  return { form: 'notice' as const, summary: boundContextSummary(summary.trim().replace(/\s+/g, ' ')) }
}

export function ruleSummary(config: PromptConfig) {
  return config.summary.trim() || config.rule?.name?.trim() || (config.name !== config.id && config.name.trim()) || config.sourceModuleId || '规则提示'
}

export const PROMPT_SOURCE = 'prompt-tool'

export function identityStampOf(config: PromptConfig, source?: PromptMessage['source'], merged = false) {
  const identity = identityOf(config)
  const plugin = !merged && typeof source?.plugin === 'string' && source.plugin ? source.plugin : identity
  const kind = source?.kind ?? config.sourceKind ?? PROMPT_SOURCE
  const moduleId = moduleIdOf(config, 'sourceModuleId')
  return {
    kind,
    ...(pluginOwner(kind) === plugin ? {} : { plugin }),
    ...(config.dedupe !== 'none' && plugin !== identity && kind !== config.sourceKind ? { dedupeKey: identity } : {}),
    ...(moduleId === undefined ? {} : { moduleId }),
  }
}

export function identityHit(source: DeliverySource | undefined, config: Config, value: string) {
  if ((!config.sourceKind || source?.kind !== config.sourceKind) && dedupeIdentityOf(source) !== value) return false
  const moduleId = moduleOf(source)
  return moduleId === undefined || moduleId === moduleIdOf(config, 'sourceModuleId')
}

export function injectedMessage(config: Config, session: Session, messages = visibleMessages(session)) {
  const value = identityOf(config)
  return messages.find(({ message, seq }) => identityHit(message.source, config, value)
    && (!config.linkedDelivery || message.source?.sessionId === session.id && seq >= (session.inheritedEventCount ?? 0)))?.message
}

export function actionStamp(config: PromptConfig, session?: Session, source?: PromptMessage['source']) {
  if (session?.id === undefined) return {}
  const merged = config.layer === 'pre-step' && config.mergeMode === 'merged'
  if (source?.memoryDelivery || (config.linkedDelivery && !merged)) {
    return { ruleId: config.ruleId, actionId: config.ruleActionId, sessionId: session.id }
  }
  return config.linkedDelivery || source?.memoryReminder ? { sessionId: session.id } : {}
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
      : (source?.moduleId ?? '') === (config.sourceModuleId ?? '')
        && source?.ruleId === config.ruleId && source?.actionId === config.ruleActionId
        && source?.sessionId === session?.id
  })
}

const PLUGIN_KIND_PREFIX = 'plugin:'

export const pluginKind = (owner: string) => `${PLUGIN_KIND_PREFIX}${owner}` as const

export const pluginOwner = (kind: unknown) => typeof kind === 'string' && kind.startsWith(PLUGIN_KIND_PREFIX)
  ? kind.slice(PLUGIN_KIND_PREFIX.length)
  : undefined

export const isPluginKind = (kind: unknown) => kind === PROMPT_SOURCE || kind === 'plugin'
  || (typeof kind === 'string' && kind.startsWith(PLUGIN_KIND_PREFIX))
