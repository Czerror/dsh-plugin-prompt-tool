import { historyEvents, viewRestricted } from './history.ts'
import { record } from './registry/definitions.ts'

interface DeliverySource extends Record<string, unknown> {
  sections?: Array<{ name?: string; text?: string }>
}
interface Message { source?: DeliverySource; [key: string]: unknown }
interface EventRecord { seq?: number; data?: unknown }
interface Session {
  id?: string
  inheritedEventCount?: number
  surface?: { nodes: readonly number[]; deriveEventMessage?(event: EventRecord): Message | undefined }
}
type Config = Record<string, unknown>
interface VisibleMessage { event: EventRecord; seq: number; message: Message }

export function eventMessage(event: unknown) {
  if (!record(event) || !record(event.data)) return
  const data = event.data
  const message = record(data.message) ? data.message : data
  return record(message.source) ? message as Message & { source: DeliverySource } : undefined
}

export function moduleIdOf(value: unknown, field: string) {
  const id = record(value) ? value[field] : undefined
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

export const moduleOf = (source: unknown) => moduleIdOf(source, 'moduleId')
export const identityOf = (config: Config): string => config.mergeMode === 'merged' ? `merged:${config.position}` : (config.identity as { value: string }).value

export function pluginIdentityOf(source: DeliverySource | undefined) {
  if (typeof source?.plugin === 'string' && source.plugin.length > 0) return source.plugin
  return pluginOwner(source?.kind)
}

export function identityStampOf(config: Config) {
  const plugin = identityOf(config)
  const moduleId = moduleIdOf(config, 'sourceModuleId')
  return {
    kind: typeof config.sourceKind === 'string' && config.sourceKind.length > 0 ? config.sourceKind : pluginKind(plugin),
    plugin,
    ...(moduleId === undefined ? {} : { moduleId }),
  }
}

export function identityHit(source: DeliverySource | undefined, config: Config, value: string) {
  if (source?.kind !== config.sourceKind && pluginIdentityOf(source) !== value) return false
  const moduleId = moduleOf(source)
  return moduleId === undefined || moduleId === moduleIdOf(config, 'sourceModuleId')
}

export function visibleMessages(input: unknown): VisibleMessage[] {
  const session = input as Session | undefined
  const events: readonly EventRecord[] = historyEvents(session)
  const visible = session?.surface && viewRestricted(session, events) ? session.surface.nodes.map(seq => events[seq]!) : events
  const seen = new Set<number>()
  const out: VisibleMessage[] = []
  for (const event of visible) {
    const seq = Number.isSafeInteger(event.seq) ? event.seq! : events.indexOf(event)
    if (seq < 0 || seen.has(seq)) continue
    seen.add(seq)
    const message = typeof session?.surface?.deriveEventMessage === 'function'
      ? session.surface.deriveEventMessage(event) : eventMessage(event)
    if (message != null) out.push({ event, seq, message })
  }
  return out
}

export function injectedMessage(config: Config, session: Session) {
  const value = identityOf(config)
  return visibleMessages(session).find(({ message, seq }) => identityHit(message.source, config, value)
    && (!config.linkedDelivery || message.source?.sessionId === session.id && seq >= (session.inheritedEventCount ?? 0)))?.message
}

export function actionStamp(config: Config, session?: Session) {
  return config.ruleId === undefined || config.ruleActionId === undefined || session?.id === undefined ? {} : {
    ruleId: config.ruleId, actionId: config.ruleActionId, sessionId: session?.id,
  }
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
  let found: VisibleMessage | undefined
  for (const entry of messages) {
    if (entry.seq < (session?.inheritedEventCount ?? 0)) continue
    const source = entry.message.source
    const matches = config.layer === 'runtime-context'
      ? source?.kind === 'runtime-context' && source.form === 'snapshot'
        && source.sections?.some(section => section.name === textRegistrationName(config, 'contextName') && typeof section.text === 'string' && section.text.length > 0)
      : (source?.moduleId ?? '') === (config.sourceModuleId ?? '')
        && source?.ruleId === config.ruleId && source?.actionId === config.ruleActionId
        && source?.sessionId === session?.id
    if (matches && (found === undefined || entry.seq > found.seq)) found = entry
  }
  return found
}

const PLUGIN_KIND_PREFIX = 'plugin:'

export const pluginKind = (owner: string) => `${PLUGIN_KIND_PREFIX}${owner}`

export const pluginOwner = (kind: unknown) => typeof kind === 'string' && kind.startsWith(PLUGIN_KIND_PREFIX)
  ? kind.slice(PLUGIN_KIND_PREFIX.length)
  : undefined

export const isPluginKind = (kind: unknown) => kind === 'plugin'
  || (typeof kind === 'string' && kind.startsWith(PLUGIN_KIND_PREFIX))
