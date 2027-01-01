import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PromptConfig, PromptDecision, PromptMessage, ResolvedPrompt } from './compile/prompt-config.ts'
import type { ComposedPreStepSources, PreStepAction, PreStepPromotion, PreStepSource } from './pre-step-source.ts'
import type { PreStepDiagnostics } from './context-activation.ts'
import type { RuleFrame } from './conditions/evaluation.ts'
import type { WarnOnce } from './shared.ts'
import {
  MAX_TRACKED_SESSIONS,
  PROMOTE_EVENTS,
  createWarnOnce,
  getService,
  isDelegated,
  keepDisposer,
  matchesModel,
  newMessageId,
} from './shared.ts'
import { eventMessage, moduleIdOf, moduleOf, pluginIdentityOf, identityOf, identityStampOf, identityHit, injectedMessage, actionStamp, findActionDelivery } from './delivery.ts'
import { interpolateVariables } from './interpolate.ts'
import { createEpochPromotion } from './compaction-epoch.ts'
import { wireLayers } from './layers.ts'
import { renderTemplate, renderTemplateAsync } from './template-frame.ts'
import { splitTemplateArgument, transformTemplate } from './template-evaluation.ts'
import { clearContextActivationDiagnostics, DIAGNOSTIC_LIMIT, selectContextActivation } from './context-activation.ts'
import { compareConfigSequence } from './order.ts'
import { ruleFrame, actionMatches, actionMemoryReminder, recheckMemoryReminder } from './conditions/evaluation.ts'
import { modelOf } from './conditions/subject.ts'
import { toolStepContext } from './tool-scope.ts'
import { composePreStepSources, promotionOwnerOf } from './pre-step-source.ts'
import { SESSION_VARIABLES_DISABLED } from './schema.ts'
import { PRE_STEP_COORDINATOR_SERVICE } from './service-names.ts'
import { frameHistory } from '../internal/history-view.ts'

type Memo = Map<string, Set<string>>
type Session = Agent['session']
interface Coordinator {
  promotion: PreStepPromotion
  registerPreset(id: string, source: PreStepSource): () => void
}
export interface PreStepBatchOptions<T> {
  sources: readonly PreStepSource[]
  ctx?: Context
  agent?: Agent
  payload?: { turn?: number; step?: number; signal?: AbortSignal }
  decision: T
  memo?: Memo
  warnOnce?: WarnOnce
  ruleFrame?: RuleFrame
}

interface Batch extends PreStepBatchOptions<PromptDecision> {
  ctx: Context
  configs: PromptConfig[]
  ruleActions: PreStepAction[]
  promotion: PreStepPromotion
  warnOnce: WarnOnce
  memo: Memo
  ruleFrame: RuleFrame
}

interface Due {
  config: PromptConfig
  resolved: ResolvedPrompt
  message?: PromptMessage
  delivery?: { block: { text: string }; confirm: () => Promise<string> }
  record?: PreStepDiagnostics['records'][number]
}
interface Placement {
  beforeAll: Set<PromptMessage>
  afterUser: Set<PromptMessage>
}

const name = 'prompt-config-engine'

const MAX_MEMO_CONFIGS = 4096

function coordinatorOf(ctx: Context) {
  const service = getService<Coordinator>(ctx, PRE_STEP_COORDINATOR_SERVICE)
  return service !== null && typeof service === 'object' && typeof service.registerPreset === 'function'
    ? service
    : undefined
}

function hasInBatch(config: PromptConfig, messages: PromptMessage[]) {
  const value = identityOf(config)
  return messages.some((message) => identityHit(message?.source, config, value))
}

function memoKey(field: string, moduleId: string | undefined, value: string, stamp: string) {
  return `${field}\u0000${moduleId ?? ''}\u0000${stamp}\u0000${value}`
}

function contextStamp(session: Session) {
  const generation = session?.surface?.replaceGeneration
  if (typeof generation === 'number') return `${generation}:${session.surface.contentGeneration ?? 0}`
  return Array.isArray(session?.surface?.nodes) ? null : '-'
}

function deliveredSessions(memo: Memo, key: string) {
  let set = memo.get(key)
  if (set === undefined) {
    if (memo.size >= MAX_MEMO_CONFIGS) memo.clear()
    set = new Set<string>()
    memo.set(key, set)
  }
  if (set.size >= MAX_TRACKED_SESSIONS) set.clear()
  return set
}

export function confirmDelivered(memo: Memo | null | undefined, session: Session | undefined | null, event: unknown) {
  if (memo === null || memo === undefined || session === null || session === undefined) return
  const source = eventMessage(event)?.source
  if (source === null || typeof source !== 'object') return
  const moduleId = moduleOf(source)
  const stamp = contextStamp(session)
  if (stamp === null) return
  for (const field of ['plugin', 'kind']) {
    const value = source[field]
    if (typeof value !== 'string' || value.length === 0) continue
    deliveredSessions(memo, memoKey(field, moduleId, value, stamp)).add(session.id)
  }
  const plugin = pluginIdentityOf(source)
  if (plugin !== undefined && source.plugin === undefined) {
    deliveredSessions(memo, memoKey('plugin', moduleId, plugin, stamp)).add(session.id)
  }
}

function alreadyDelivered(config: PromptConfig, session: Session, memo: Memo, frame: RuleFrame) {
  if (config.linkedDelivery) {
    const messages = frameHistory(session, frame.subject).messages
    return config.mergeMode === 'merged'
      ? injectedMessage(config, session, messages) !== undefined : findActionDelivery(session, config, messages) !== undefined
  }
  const stamp = contextStamp(session)
  const modules = [moduleIdOf(config, 'sourceModuleId') ?? '', '']
  const confirmed = (field: string, value: string) => stamp !== null && modules.some((moduleId) =>
    memo.get(memoKey(field, moduleId, value, stamp))?.has(session.id) === true)
  if (confirmed('plugin', identityOf(config))) return true
  if (typeof config.sourceKind === 'string' && confirmed('kind', config.sourceKind)) return true
  const message = injectedMessage(config, session, frameHistory(session, frame.subject).messages)
  if (message === undefined) return false
  if (session.id !== undefined) confirmDelivered(memo, session, { data: { message } })
  return true
}

const PRE_STEP_ROLE = 'user'

function userAnchorIndex(messages: PromptMessage[]) {
  for (let index = 0, length = messages.length; index < length; index++) {
    const message = messages[index]
    const source = message?.source
    if (source?.kind === 'user' && source.plugin === undefined && typeof message === 'object') return index
  }
  return -1
}

function downgradeRole(config: PromptConfig, requested: unknown, warnOnce: WarnOnce) {
  if (typeof requested !== 'string' || requested === PRE_STEP_ROLE) return undefined
  warnOnce(`${name}: config ${String(config?.id ?? '<unknown>')} role ${JSON.stringify(requested)} cannot be injected in pre-step, message downgraded to "${PRE_STEP_ROLE}"`)
  return requested
}

function contentOf({ resolved }: Due): readonly unknown[] {
  return Array.isArray(resolved.content) ? resolved.content : [{ type: 'text', text: resolved.text }]
}

function buildMessage(group: Due[], warnOnce: WarnOnce, session: Session) {
  const base = group[0]!
  const { config, resolved } = base
  const sourceValue = identityOf(config)
  const requested = downgradeRole(config, typeof resolved.role === 'string' ? resolved.role : config.role, warnOnce)
  const moduleId = moduleIdOf(config, 'sourceModuleId')
  const source = resolved.source !== null && typeof resolved.source === 'object'
    ? {
        ...resolved.source,
        plugin: typeof resolved.source.plugin === 'string' && resolved.source.plugin.length > 0 ? resolved.source.plugin : sourceValue,
        ...(resolved.source.kind === undefined ? { kind: identityStampOf({ ...config, sourceKind: undefined }).kind } : {}),
        ...(moduleId === undefined ? {} : { moduleId }),
      }
    : {
        ...identityStampOf(config),
        ...(typeof config.form === 'string' ? { form: config.form } : {}),
        ...(typeof config.summary === 'string' && config.summary.length > 0 ? { summary: config.summary } : {}),
      }
  return {
    id: typeof resolved.id === 'string' && resolved.id.length > 0 ? resolved.id : newMessageId(config.id),
    role: PRE_STEP_ROLE,
    content: group.length === 1 ? contentOf(base) : group.flatMap(contentOf),
    source: { ...source, ...actionStamp(config, session), ...(requested === undefined ? {} : { requestedRole: requested }) },
  }
}

function writesOnly(config: PromptConfig) {
  return transformTemplate(config.texts.join('\n\n'), body => {
    const [operation] = splitTemplateArgument(body)
    return /\.(set|add)$/.test(operation.trim()) ? '' : 'text'
  }) === ''
}

function batchScope(options: Batch, frame: RuleFrame) {
  const { agent, decision, configs, promotion, warnOnce } = options
  const session = agent?.session
  if (decision === null || typeof decision !== 'object' || decision.kind === 'reject'
    || agent === undefined || session === undefined) return undefined
  const messages = Array.isArray(decision.messages) ? [...decision.messages] : []
  const { main, withSubagents } = promotion
  const delegated = isDelegated(session)
  const qualified = configs.filter((config) => config.layer === 'pre-step'
    && !(config.audience === 'main' && delegated)
    && !(config.audience === 'subagent' && !delegated)
    && matchesModel(config.modelScope, modelOf(frame.subject, agent))
    && (config.promotion !== 'main' || main.status(agent).promoted)
    && (config.promotion !== 'include-subagents' || withSubagents.status(agent).promoted)
    && actionMatches(config, frame))
  const context = { agent, signal: options.payload?.signal }
  const estimateTokens = (text: string) => getService<{ estimateMessage(message: PromptMessage): number }>(options.ctx, 'tokenMeter')
    ?.estimateMessage({ role: PRE_STEP_ROLE, content: [{ type: 'text', text }] })
  type Preview = { text: string; writes?: boolean; reads?: boolean; confirm?: () => Promise<string> }
  let committedWrite = false
  const previews = new Map<PromptConfig, Preview>()
  const preview = (config: PromptConfig) => {
    const previous = previews.get(config)
    if (previous) return previous
    const settings = { enabled: config[SESSION_VARIABLES_DISABLED] !== true, warn: warnOnce, samples: new Map<string, string>() }
    const result: Preview = { text: '' }
    const checkDelivery = (actual: string) => {
      if (config.strategy !== 'context-activation') return
      if (!actual && result.writes) throw new Error('投递前正文为空')
      if (actual !== result.text && !contextActivation.reserve?.(config, actual)) throw new Error('投递前正文超出预算')
    }
    result.text = renderTemplate(config, context, { ...settings, preview(writes, reads, assertCurrent) {
      result.writes = writes
      result.reads = reads
      result.confirm = async () => {
        assertCurrent?.(context)
        if (!writes && !(committedWrite && reads)) return result.text
        const text = await renderTemplateAsync(config, context, { ...settings, checkDelivery })
        if (writes) committedWrite = true
        return text
      }
    } })
    previews.set(config, result)
    return result
  }
  const contextActivation = selectContextActivation(qualified, session, messages, warnOnce, config => {
    if (config[SESSION_VARIABLES_DISABLED] === true) return { module: {}, global: {} }
    const snapshot = config.variableStore?.read(config.sourceModuleId!, context) ?? { module: config.variables, global: {}, session: undefined }
    return { ...snapshot, sessionVariables: snapshot.session, readRuntime: (key: string) => config.variableStore?.readRuntime?.(config.sourceModuleId!, key, context) }
  }, { preview: config => preview(config).text, estimateTokens, subject: frame.subject })
  const outer = options.payload !== undefined && outerFilters.has(options.payload)
  return {
    preview,
    deferStatic: outer || contextActivation.size > 0 || options.ruleActions.some(action => action.kind === 'pre-step-filter'),
    checkMessages: outer || options.ruleActions.some(action => action.kind !== 'instruction-policy'),
    pendingWrite: false,
    deliveries: [] as Due[],
    qualified: new Set(qualified),
    preStep: {
      records: [] as PreStepDiagnostics['records'], truncated: false,
      turn: Number.isSafeInteger(options.payload?.turn) ? options.payload!.turn : undefined,
      step: Number.isSafeInteger(options.payload?.step) ? options.payload!.step : undefined,
    },
    contextActivation,
  }
}

type DeliveryConfirmation = (decision: PromptDecision) => Promise<PromptDecision>
const outerFilters = new WeakMap<object, DeliveryConfirmation[]>()

export function withPreStepFilters(dispatch: (...args: unknown[]) => unknown) {
  return async (payload: object, next: () => unknown) => {
    if (outerFilters.has(payload)) return dispatch(payload, next)
    const confirmations: DeliveryConfirmation[] = []
    outerFilters.set(payload, confirmations)
    try {
      let decision = await dispatch(payload, next) as PromptDecision
      for (const confirm of confirmations) decision = await confirm(decision)
      return decision
    } finally { outerFilters.delete(payload) }
  }
}

async function confirmDeliveries(decision: PromptDecision, scope: ReturnType<typeof batchScope>, warn: WarnOnce) {
  if (!scope) return decision
  scope.contextActivation.diagnostics.preStep = scope.preStep
  if (!scope.deliveries.length) return decision
  const messages = new Set(decision.kind === 'reject' ? [] : decision.messages)
  for (const entry of scope.deliveries.sort((a, b) => compareConfigSequence(a.config, b.config))) {
    const { message, delivery } = entry
    if (decision.kind === 'reject' || message && (!messages.has(message) || delivery && !message.content?.includes(delivery.block))) {
      if (entry.record) entry.record.result = decision.kind === 'reject' ? 'rejected' : 'removed'
      continue
    }
    try {
      if (delivery) {
        const text = await delivery.confirm()
        if (!message || !text) {
          if (entry.record) entry.record.result = 'empty'
          if (!message) continue
          message.content = message.content?.filter(item => item !== delivery.block)
          if (!message.content?.length) messages.delete(message)
          continue
        }
        delivery.block.text = text
      }
      scope.contextActivation.commit?.(entry.config)
    } catch (error) {
      warn('prompt-config-engine: ' + entry.config.id + ' 变量提交失败：' + String(error instanceof Error ? error.message : error))
      if (entry.record) entry.record.result = 'error'
      if (!message) continue
      message.content = message.content?.filter(item => item !== delivery?.block)
      if (!message.content?.length) messages.delete(message)
    }
  }
  return decision.kind === 'reject' || messages.size === decision.messages?.length ? decision : { ...decision, messages: decision.messages?.filter(message => messages.has(message)) }
}

export function runPreStepBatch<T extends PromptDecision>(options: PreStepBatchOptions<T>): Promise<T>
export async function runPreStepBatch(options: PreStepBatchOptions<PromptDecision> & {
  composed?: ComposedPreStepSources
  frozenActionMatches?: RuleFrame['frozenActionMatches']
}) {
  if (!Array.isArray(options.sources)) {
    throw new TypeError('runPreStepBatch requires a sources array')
  }
  const sources: readonly PreStepSource[] = options.sources
  const composed = options.composed ?? composePreStepSources(sources)
  if (composed.configs.length === 0 && composed.ruleActions.length === 0) {
    clearContextActivationDiagnostics(options.agent?.session)
    return options.decision
  }
  const ctx = options.ctx ?? sources[0]!.ctx
  const initialFrame = options.ruleFrame ?? ruleFrame('agent/pre-step', [{ ...options.payload, agent: options.agent, messages: options.decision?.messages ?? [] }], options.warnOnce, ctx, composed.report)
  if (options.frozenActionMatches?.size) initialFrame.frozenActionMatches = options.frozenActionMatches
  const batchOptions: Batch = { ...options, ...composed, ctx, promotion: composed.promotion!, memo: options.memo ?? new Map(), warnOnce: initialFrame.warnOnce, ruleFrame: initialFrame }
  let scope: ReturnType<typeof batchScope>
  try {
    scope = batchScope(batchOptions, initialFrame)
  } catch (error) {
    options.warnOnce?.(`${name}: prompt config failed, skipping: ${String(error instanceof Error ? error.message : error)}`)
  }
  const finish = (decision: PromptDecision) => {
    const confirmations = options.payload && outerFilters.get(options.payload)
    if (!confirmations || !scope?.deliveries.length) return confirmDeliveries(decision, scope, initialFrame.warnOnce)
    confirmations.push(final => confirmDeliveries(final, scope, initialFrame.warnOnce))
    return decision
  }
  if (composed.ruleActions.length === 0) {
    const orderedConfigs = [...composed.configs].sort(compareConfigSequence)
    const decision = await runPromptConfigBatch({ ...batchOptions, configs: orderedConfigs, scope })
    return finish(decision)
  }
  const entries = [...composed.configs, ...composed.ruleActions].sort(compareConfigSequence)
  let decision = options.decision
  if (decision?.kind === 'reject') return decision
  let pending: PromptConfig[] = []
  const placement: Placement = { beforeAll: new Set(), afterUser: new Set() }
  const flush = async () => {
    if (pending.length) decision = await runPromptConfigBatch({ ...batchOptions, decision, configs: pending, placement, scope })
    pending = []
  }
  for (const entry of entries) {
    if ('layer' in entry) { pending.push(entry); continue }
    if (entry.kind !== 'instruction-policy') await flush()
    if (actionMatches(entry, initialFrame)) decision = await entry.handler(options.payload ?? initialFrame.args[0], () => decision, initialFrame)
  }
  await flush()
  return finish(decision)
}

function observeText(preStep: PreStepDiagnostics, { sourceModuleId: moduleId, ruleId, ruleActionId: actionId }: PromptConfig) {
  if (!moduleId || !ruleId || !actionId) return
  if (preStep.records.length >= DIAGNOSTIC_LIMIT) {
    preStep.truncated = true
    return
  }
  const record: PreStepDiagnostics['records'][number] = { moduleId, ruleId, actionId, result: 'skipped' }
  preStep.records.push(record)
  return record
}

async function runPromptConfigBatch(options: Batch & { placement?: Placement; scope: ReturnType<typeof batchScope> }) {
  const { ctx, agent, decision, configs, memo, warnOnce, scope } = options
  if (decision === null || typeof decision !== 'object') return decision
  if (decision.kind === 'reject') return decision
  if (agent === undefined) return decision
  const session = agent.session
  if (session === undefined) return decision
  if (scope === undefined) return decision
  try {
    const messages = Array.isArray(decision.messages) ? [...decision.messages] : []
    let changed = false

    const due: Due[] = []
    for (const config of configs) {
      if (!scope.qualified.has(config)) continue
      const record = observeText(scope.preStep, config)
      try {
        if (config.position === 'after-user' && userAnchorIndex(messages) < 0) {
          if (record) record.result = 'no-user'
          warnOnce(`${name}: after-user config(s) ${config.id} skipped this batch — no user message anchor`)
          continue
        }

        if (config.dedupe === 'session' && alreadyDelivered(config, session, memo, options.ruleFrame)) {
          if (record) record.result = 'session-duplicate'
          continue
        }
        if (config.dedupe === 'batch' && hasInBatch(config, messages)) {
          if (record) record.result = 'batch-duplicate'
          continue
        }

        const reminder = actionMemoryReminder(config, options.ruleFrame)
        const signal = options.payload?.signal
        if (signal?.aborted) continue
        const resolved = await config.resolve!({ ...toolStepContext(options.payload), ctx, agent, session, signal, decision, messages, contextActivationSelected: scope.contextActivation.has(config) })
        if (signal?.aborted) continue
        if (resolved === null || resolved === undefined) {
          if (record) record.result = 'empty'
          continue
        }
        if (!recheckMemoryReminder(config, options.ruleFrame, reminder)) continue
        const patched = { ...resolved }
        let delivery: Due['delivery']
        if (reminder !== undefined) patched.source = { ...patched.source, memoryReminder: { pendingVersion: reminder.pendingVersion, epoch: reminder.epoch } }
        const snapshot = config[SESSION_VARIABLES_DISABLED] !== true && config.fill !== 'memory-context' && config.fill !== 'memory-context-changes' && config.params?.templateEvaluation !== true
          && [patched.text, ...config.texts].some(text => typeof text === 'string' && text.includes('{{'))
          ? config.variableStore?.read(config.sourceModuleId!, { agent, signal }) : undefined
        const mergedVars = {
          ...(config[SESSION_VARIABLES_DISABLED] === true ? {} : snapshot?.effective ?? config.variables),
          ...(resolved.variables !== null && typeof resolved.variables === 'object' ? resolved.variables : {}),
        }
        const literalKeys = new Set(Object.keys(snapshot?.session ?? {}).filter(key => !Object.hasOwn(resolved.variables ?? {}, key)))
        if (config.fill === 'memory-context' || config.fill === 'memory-context-changes') {
          patched.content = typeof patched.text === 'string' && patched.text.length > 0 ? [{ type: 'text', text: patched.text }] : []
        } else if (config.params?.templateEvaluation === true) {
          const orderedTemplate = scope.deferStatic && config.strategy === 'static' && config.texts.some(text => text.includes('{{'))
          if (config.strategy === 'context-activation' || orderedTemplate) {
            const preview = scope.preview(config)
            patched.text = preview.text
            const block = { type: 'text', text: preview.text }
            if (preview.confirm) delivery = { block, confirm: preview.confirm }
            if (orderedTemplate && !scope.contextActivation.size && preview.writes && !preview.text
              && (!scope.pendingWrite || !preview.reads || writesOnly(config))) {
              if (scope.pendingWrite) scope.deliveries.push({ config, resolved: patched, record, delivery })
              else {
                await preview.confirm?.()
                if (record) record.result = 'empty'
              }
              continue
            }
            const deferred = orderedTemplate && preview.writes || scope.pendingWrite && preview.reads && !preview.writes
            patched.content = preview.text.length || deferred ? [block] : []
            if (preview.writes && patched.content.length) scope.pendingWrite = true
          } else {
            patched.text = await renderTemplateAsync({ ...config, texts: config.texts.length ? config.texts : [patched.text ?? ''] }, { agent, signal }, { enabled: config[SESSION_VARIABLES_DISABLED] !== true, warn: warnOnce })
            patched.content = patched.text.length > 0 ? [{ type: 'text', text: patched.text }] : []
          }
          if (signal?.aborted || !recheckMemoryReminder(config, options.ruleFrame, reminder)) continue
        } else if (typeof patched.text === 'string') {
          patched.text = interpolateVariables(patched.text, mergedVars, session, undefined, config.id, literalKeys)
        }
        if (config.texts.length > 0 && config.params?.templateEvaluation !== true && config.fill !== 'memory-context' && config.fill !== 'memory-context-changes') {
          const blocks = config.texts
            .map((item, index) => interpolateVariables(item, mergedVars, session, undefined, `${config.id}#${index}`, literalKeys))
            .filter((item) => item.length > 0)
            .map((item) => ({ type: 'text', text: item }))
          patched.content = blocks
        }
        const hasText = typeof patched.text === 'string' && patched.text.length > 0
        const hasContent = Array.isArray(patched.content) && patched.content.length > 0
        if (!hasText && !hasContent) {
          if (record) record.result = 'empty'
          continue
        }
        due.push({ config, resolved: patched, record, delivery })
      } catch (error) {
        if (record) record.result = 'error'
        warnOnce(`${name}: config ${String(config?.id ?? '<unknown>')} failed, skipping: ${String(error instanceof Error ? error.message : error)}`)
      }
    }

    const orderedGroups: Due[][] = []
    const lastAtPosition = new Map<string, Due[]>()
    for (const entry of due) {
      const previous = lastAtPosition.get(entry.config.position)
      const base = previous?.[0]?.config
      // 增量回执校验单个动作的正文摘要，合并会丢失其他动作的来源。
      if (entry.config.fill !== 'memory-context-changes' && base?.fill !== 'memory-context-changes'
        && entry.config.mergeMode === 'merged' && base?.mergeMode === 'merged'
        && entry.config.sourceModuleId === base.sourceModuleId) previous!.push(entry)
      else {
        const group = [entry]
        orderedGroups.push(group)
        lastAtPosition.set(entry.config.position, group)
      }
    }

    const planned = []
    for (const group of orderedGroups) {
      const base = group[0]!
      const message = buildMessage(group, warnOnce, agent.session)
      if (group.length > 1) {
        if (message.source !== null && typeof message.source === 'object') {
          message.source = { ...message.source, plugin: identityOf(base.config) }
        }
        for (const entry of group.slice(1)) {
          const requested = downgradeRole(entry.config, typeof entry.resolved.role === 'string' ? entry.resolved.role : entry.config.role, warnOnce)
          if (requested !== undefined && message.source.requestedRole === undefined) {
            message.source = { ...message.source, requestedRole: requested }
          }
        }
      }
      planned.push({ position: base.config.position, message, group })
    }

    const markGroup = ({ group, message }: {group: Due[]; message: PromptMessage}) => {
      for (const entry of group) {
        if (entry.record) entry.record.result = 'included'
        if (entry.delivery || scope.contextActivation.has(entry.config) || entry.record && scope.checkMessages) {
          entry.message = message
          scope.deliveries.push(entry)
        }
      }
    }
    const beforeAll = planned.filter((item) => item.position === 'before-all')
    const afterUser = planned.filter((item) => item.position !== 'before-all' && item.position !== 'after-all')
    const afterAll = planned.filter((item) => item.position === 'after-all')
    if (beforeAll.length > 0) {
      const index = options.placement === undefined ? 0 : messages.findLastIndex(message => options.placement!.beforeAll.has(message)) + 1
      messages.splice(index, 0, ...beforeAll.map((item) => item.message))
      for (const item of beforeAll) options.placement?.beforeAll.add(item.message)
      for (const item of beforeAll) markGroup(item)
      changed = true
    }
    const userIndex = userAnchorIndex(messages)
    if (afterUser.length > 0 && userIndex < 0) {
      warnOnce(`${name}: after-user config(s) ${afterUser.map((item) => item.group[0]!.config.id).join(', ')} skipped this batch — no user message anchor`)
    }
    if (afterUser.length > 0 && userIndex >= 0) {
      const last = options.placement === undefined ? -1 : messages.findLastIndex(message => options.placement!.afterUser.has(message))
      messages.splice(Math.max(userIndex, last) + 1, 0, ...afterUser.map((item) => item.message))
      for (const item of afterUser) options.placement?.afterUser.add(item.message)
      for (const item of afterUser) markGroup(item)
      changed = true
    }
    if (afterAll.length > 0) {
      messages.push(...afterAll.map((item) => item.message))
      for (const item of afterAll) markGroup(item)
      changed = true
    }

    return changed ? { ...decision, messages } : decision
  } catch (error) {
    warnOnce(`${name}: prompt config failed, skipping: ${String(error instanceof Error ? error.message : error)}`)
    return decision
  }
}

function effectivePromptConfigs(configs: readonly PromptConfig[]) {
  const list = configs.filter((config) => config !== undefined && config !== null)
  const claimedGroups = new Set<string>()
  return list.filter((config) => {
    if (config.enabled === false) return false
    if (config.group !== undefined && config.exclusive === true) {
      if (claimedGroups.has(config.group)) return false
      claimedGroups.add(config.group)
    }
    return true
  })
}

export function applyPromptConfigSources(sources: readonly PreStepSource[], options: { layers?: false | string[]; agent?: Agent; prepend?: boolean } = {}) {
  if (!Array.isArray(sources) || sources.length === 0) return () => {}
  const ctx: Context = sources[0]!.ctx
  if (sources.some(source => source.ctx !== ctx)) {
    throw new TypeError('prompt-tool: all pre-step sources in one apply call must share the same ctx')
  }
  const warnOnce = createWarnOnce(ctx, name)
  const selected = sources.map((source: PreStepSource) => ({ ...source, configs: effectivePromptConfigs(source.configs) }))
  const owner = promotionOwnerOf(selected)
  const coordinator = coordinatorOf(ctx)
  const coordinatorPromotion = coordinator?.promotion
  if (coordinator !== undefined && coordinatorPromotion === undefined) {
    throw new TypeError('prompt-tool: pre-step coordinator v2 must expose a promotion owner')
  }
  if (coordinatorPromotion !== undefined && owner !== undefined && owner !== coordinatorPromotion) {
    throw new TypeError('prompt-tool: pre-step sources must use the active coordinator promotion owner')
  }
  const fallbackBacked = owner === undefined
  const fallbackPromotion = fallbackBacked
    ? {
      main: createEpochPromotion(PROMOTE_EVENTS.either, { includeSubagents: false }),
      withSubagents: createEpochPromotion(PROMOTE_EVENTS.either, { includeSubagents: true }),
    }
    : undefined
  const standalonePromotion = owner ?? fallbackPromotion!
  let activePromotion = coordinatorPromotion ?? standalonePromotion
  let prepared = selected.map(source => ({ ...source, promotion: activePromotion }))
  let feedsPromotion = fallbackBacked && activePromotion === fallbackPromotion
  const releaseLayers = options.layers === false ? () => {} : wireLayers(ctx, selected.flatMap(source => source.configs)
    .filter(config => config.layer !== 'pre-step'), warnOnce, { agent: options.agent })
  const injectedMemo: Memo = new Map()
  const observerDisposer = ctx.on('session/event', (session, event) => {
    if (feedsPromotion) {
      activePromotion.main.observe(session, event)
      activePromotion.withSubagents.observe(session, event)
    }
    confirmDelivered(injectedMemo, session, event)
  })
  const prepend = options.prepend === true || prepared.some(source => source.configs.some(config => config.prepend === true))
  const registrations = new Map<string, () => void>()
  let active = true
  const releaseRegistrations = () => {
    for (const dispose of registrations.values()) {
      try { dispose() } catch {}
    }
    registrations.clear()
  }
  const setOwner = (promotion: PreStepPromotion) => {
    activePromotion = promotion
    feedsPromotion = fallbackBacked && promotion === fallbackPromotion
    prepared = selected.map(source => ({ ...source, promotion }))
  }
  const registerAll = (target: Coordinator) => {
    try {
      for (const source of prepared) {
        if (registrations.has(source.sourceId)) throw new TypeError(`prompt-tool: duplicate pre-step sourceId ${source.sourceId}`)
        registrations.set(source.sourceId, target.registerPreset(source.sourceId, source) ?? (() => {}))
      }
    } catch (error) {
      releaseRegistrations()
      throw error
    }
  }
  let registeredCoordinator = coordinator
  if (coordinator !== undefined) {
    try {
      registerAll(coordinator)
    } catch (error) {
      try { observerDisposer() } catch {}
      releaseLayers()
      throw error
    }
  }
  const preStepDisposer = ctx.on('agent/pre-step', async (payload, next) => {
    if (!active) return next()
    const current = coordinatorOf(ctx)
    if (current !== registeredCoordinator) {
      releaseRegistrations()
      if (current === undefined) {
        warnOnce(`${name}: pre-step coordinator unavailable, resuming standalone execution`)
        setOwner(standalonePromotion)
      } else {
        if (current.promotion === undefined) {
          warnOnce(`${name}: pre-step coordinator v2 owner unavailable, keeping standalone execution`)
          setOwner(standalonePromotion)
        } else {
          setOwner(current.promotion)
        }
      }
      registeredCoordinator = current
    }
    if (current !== undefined && current.promotion !== undefined) {
      if (registrations.size === 0) registerAll(current)
      return next()
    }
    const decision = await next()
    if (!active) return decision
    return runPreStepBatch({
      sources: prepared,
      ctx,
      payload,
      agent: payload?.agent,
      decision,
      memo: injectedMemo,
      warnOnce,
    })
  }, { prepend })
  const release = () => {
    active = false
    releaseRegistrations()
    injectedMemo.clear()
  }
  keepDisposer(ctx, release)
  return () => {
    release()
    try { preStepDisposer() } catch {}
    try { observerDisposer() } catch {}
    releaseLayers()
  }
}
