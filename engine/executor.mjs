import {
  MAX_TRACKED_SESSIONS,
  PROMOTE_EVENTS,
  createWarnOnce,
  getService,
  isDelegated,
  keepDisposer,
  matchesModel,
  newMessageId,
} from './shared.mjs'
import { eventMessage, moduleIdOf, moduleOf, pluginIdentityOf, identityOf, identityStampOf, identityHit, injectedMessage, actionStamp, findActionDelivery } from './delivery.mjs'
import { interpolateVariables } from './interpolate.mjs'
import { createEpochPromotion } from './compaction-epoch.mjs'
import { wireLayers } from './layers.mjs'
import { renderTemplateAsync } from './template-frame.mjs'
import { clearContextActivationDiagnostics, DIAGNOSTIC_LIMIT, selectContextActivation } from './context-activation.mjs'
import { compareConfigSequence } from './order.mjs'
import { ruleFrame, actionMatches, actionSoulReminder, recheckSoulReminder } from './conditions/evaluation.mjs'
import { modelOf } from './conditions/subject.mjs'
import { toolStepContext } from './tool-scope.mjs'
import { composePreStepSources, promotionOwnerOf } from './pre-step-source.mjs'
import { SESSION_VARIABLES_DISABLED } from './schema.mjs'
import { PRE_STEP_COORDINATOR_SERVICE } from './service-names.mjs'

const name = 'prompt-config-engine'

const MAX_MEMO_CONFIGS = 4096

function coordinatorOf(ctx) {
  const service = getService(ctx, PRE_STEP_COORDINATOR_SERVICE)
  return service !== null && typeof service === 'object' && typeof service.registerPreset === 'function'
    ? service
    : undefined
}

function hasInBatch(config, messages) {
  const value = identityOf(config)
  return messages.some((message) => identityHit(message?.source, config, value))
}

function memoKey(field, moduleId, value, stamp) {
  return `${field}\u0000${moduleId ?? ''}\u0000${stamp}\u0000${value}`
}

function contextStamp(session) {
  const generation = session?.surface?.replaceGeneration
  if (typeof generation === 'number') return `${generation}:${session.surface.contentGeneration ?? 0}`
  return Array.isArray(session?.surface?.nodes) ? null : '-'
}

function deliveredSessions(memo, key) {
  let set = memo.get(key)
  if (set === undefined) {
    if (memo.size >= MAX_MEMO_CONFIGS) memo.clear()
    set = new Set()
    memo.set(key, set)
  }
  if (set.size >= MAX_TRACKED_SESSIONS) set.clear()
  return set
}

export function confirmDelivered(memo, session, event) {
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

function alreadyDelivered(config, session, memo) {
  if (config.linkedDelivery) return config.mergeMode === 'merged'
    ? injectedMessage(config, session) !== undefined : findActionDelivery(session, config) !== undefined
  const stamp = contextStamp(session)
  const modules = [moduleIdOf(config, 'sourceModuleId') ?? '', '']
  const confirmed = (field, value) => stamp !== null && modules.some((moduleId) =>
    memo.get(memoKey(field, moduleId, value, stamp))?.has(session.id) === true)
  if (confirmed('plugin', identityOf(config))) return true
  if (typeof config.sourceKind === 'string' && confirmed('kind', config.sourceKind)) return true
  const message = injectedMessage(config, session)
  if (message === undefined) return false
  if (session.id !== undefined) confirmDelivered(memo, session, { data: { message } })
  return true
}

const PRE_STEP_ROLE = 'user'

function userAnchorIndex(messages) {
  for (let index = 0, length = messages.length; index < length; index++) {
    const message = messages[index]
    const source = message?.source
    if (source?.kind === 'user' && source.plugin === undefined && typeof message === 'object') return index
  }
  return -1
}

function downgradeRole(config, requested, warnOnce) {
  if (typeof requested !== 'string' || requested === PRE_STEP_ROLE) return undefined
  warnOnce(`${name}: config ${String(config?.id ?? '<unknown>')} role ${JSON.stringify(requested)} cannot be injected in pre-step, message downgraded to "${PRE_STEP_ROLE}"`)
  return requested
}

function buildMessage(config, resolved, warnOnce, session) {
  const text = typeof resolved.text === 'string' ? resolved.text : ''
  const defaultContent = config.texts.length > 0
    ? config.texts.map((item) => ({ type: 'text', text: item }))
    : [{ type: 'text', text }]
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
    content: Array.isArray(resolved.content) ? resolved.content : defaultContent,
    source: { ...source, ...actionStamp(config, session), ...(requested === undefined ? {} : { requestedRole: requested }) },
  }
}

function batchScope(options, frame) {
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
  return {
    qualified: new Set(qualified),
    preStep: {
      records: [], truncated: false,
      turn: Number.isSafeInteger(options.payload?.turn) ? options.payload.turn : undefined,
      step: Number.isSafeInteger(options.payload?.step) ? options.payload.step : undefined,
    },
    contextActivation: selectContextActivation(qualified, session, messages, warnOnce, config => config[SESSION_VARIABLES_DISABLED] === true
      ? { module: {}, global: {} } : (() => {
        const context = { agent, signal: options.payload?.signal }
        const snapshot = config.variableStore?.read(config.sourceModuleId, context) ?? { module: config.variables, global: {} }
        return { ...snapshot, sessionVariables: snapshot.session, readRuntime: key => config.variableStore?.readRuntime?.(config.sourceModuleId, key, context) }
      })()),
  }
}

export async function runPreStepBatch(options) {
  if (!Array.isArray(options.sources)) {
    throw new TypeError('runPreStepBatch requires a sources array')
  }
  const sources = options.sources
  const composed = composePreStepSources(sources)
  if (composed.configs.length === 0 && composed.ruleActions.length === 0) {
    clearContextActivationDiagnostics(options.agent?.session)
    return options.decision
  }
  const ctx = options.ctx ?? sources[0]?.ctx
  const initialFrame = options.ruleFrame ?? ruleFrame('agent/pre-step', [{ ...options.payload, agent: options.agent, messages: options.decision?.messages ?? [] }], options.warnOnce, ctx, composed.report)
  const batchOptions = { ...options, ...composed, ctx }
  let scope
  try {
    scope = batchScope(batchOptions, initialFrame)
  } catch (error) {
    options.warnOnce?.(`${name}: prompt config failed, skipping: ${String((error && error.message) || error)}`)
  }
  const orderedConfigs = [...composed.configs].sort(compareConfigSequence)
  if (composed.ruleActions.length === 0) {
    const decision = await runPromptConfigBatch({ ...batchOptions, configs: orderedConfigs, ruleFrame: initialFrame, scope })
    if (scope) scope.contextActivation.diagnostics.preStep = scope.preStep
    return decision
  }
  const entries = [...orderedConfigs.map(config => ({ ...config, config })), ...composed.ruleActions].sort(compareConfigSequence)
  let decision = options.decision
  if (decision?.kind === 'reject') return decision
  let pending = []
  const placement = { beforeAll: new Set(), afterUser: new Set(), inserted: new Map() }
  const flush = async () => {
    if (pending.length) decision = await runPromptConfigBatch({ ...batchOptions, decision, configs: pending, ruleFrame: initialFrame, placement, scope })
    pending = []
  }
  for (const entry of entries) {
    if (entry.config) { pending.push(entry.config); continue }
    await flush()
    if (actionMatches(entry, initialFrame)) decision = await entry.handler(options.payload ?? initialFrame.args[0], () => decision, initialFrame)
  }
  await flush()
  if (placement.inserted.size) {
    const rejected = decision.kind === 'reject'
    if (!rejected) {
      for (const message of decision.messages) placement.inserted.delete(message)
    }
    for (const group of placement.inserted.values()) {
      for (const entry of group) if (entry.record) entry.record.result = rejected ? 'rejected' : 'removed'
    }
  }
  if (scope) scope.contextActivation.diagnostics.preStep = scope.preStep
  return decision
}

function observeText(preStep, { sourceModuleId: moduleId, ruleId, ruleActionId: actionId }) {
  if (![moduleId, ruleId, actionId].every(id => typeof id === 'string' && id.length > 0)) return
  if (preStep.records.length >= DIAGNOSTIC_LIMIT) {
    preStep.truncated = true
    return
  }
  const record = { moduleId, ruleId, actionId, result: 'skipped' }
  preStep.records.push(record)
  return record
}

async function runPromptConfigBatch(options) {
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

    const due = []
    for (const config of configs) {
      if (!scope.qualified.has(config)) continue
      const record = observeText(scope.preStep, config)
      try {
        if (config.position === 'after-user' && userAnchorIndex(messages) < 0) {
          if (record) record.result = 'no-user'
          warnOnce(`${name}: after-user config(s) ${config.id} skipped this batch — no user message anchor`)
          continue
        }

        if (config.dedupe === 'session' && alreadyDelivered(config, session, memo)) {
          if (record) record.result = 'session-duplicate'
          continue
        }
        if (config.dedupe === 'batch' && hasInBatch(config, messages)) {
          if (record) record.result = 'batch-duplicate'
          continue
        }

        const reminder = actionSoulReminder(config, options.ruleFrame)
        const signal = options.payload?.signal
        if (signal?.aborted) continue
        const resolved = await config.resolve({ ...toolStepContext(options.payload), ctx, agent, session, signal, decision, messages, contextActivationSelected: scope.contextActivation.has(config) })
        if (signal?.aborted) continue
        if (resolved === null || resolved === undefined) {
          if (record) record.result = 'empty'
          continue
        }
        if (!recheckSoulReminder(config, options.ruleFrame, reminder)) continue
        const patched = { ...resolved }
        if (reminder !== undefined) patched.source = { ...patched.source, soulReminder: { pendingVersion: reminder.pendingVersion, epoch: reminder.epoch } }
        const snapshot = config[SESSION_VARIABLES_DISABLED] !== true && config.fill !== 'soul-self' && config.fill !== 'soul-self-changes' && config.params?.templateEvaluation !== true
          && [patched.text, ...config.texts].some(text => typeof text === 'string' && text.includes('{{'))
          ? config.variableStore?.read(config.sourceModuleId, { agent, signal }) : undefined
        const mergedVars = {
          ...(config[SESSION_VARIABLES_DISABLED] === true ? {} : snapshot?.effective ?? config.variables),
          ...(resolved.variables !== null && typeof resolved.variables === 'object' ? resolved.variables : {}),
        }
        const literalKeys = new Set(Object.keys(snapshot?.session ?? {}).filter(key => !Object.hasOwn(resolved.variables ?? {}, key)))
        if (config.fill === 'soul-self' || config.fill === 'soul-self-changes') {
          patched.content = typeof patched.text === 'string' && patched.text.length > 0 ? [{ type: 'text', text: patched.text }] : []
        } else if (config.params?.templateEvaluation === true) {
          patched.text = await renderTemplateAsync({ ...config, texts: config.texts.length ? config.texts : [patched.text ?? ''] }, { agent, signal }, { enabled: config[SESSION_VARIABLES_DISABLED] !== true, warn: warnOnce })
          if (signal?.aborted || !recheckSoulReminder(config, options.ruleFrame, reminder)) continue
          patched.content = patched.text.length > 0 ? [{ type: 'text', text: patched.text }] : []
        } else if (typeof patched.text === 'string') {
          patched.text = interpolateVariables(patched.text, mergedVars, session, undefined, config.id, literalKeys)
        }
        if (config.texts.length > 0 && config.params?.templateEvaluation !== true && config.fill !== 'soul-self' && config.fill !== 'soul-self-changes') {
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
        due.push({ config, resolved: patched, record })
      } catch (error) {
        if (record) record.result = 'error'
        warnOnce(`${name}: config ${String(config?.id ?? '<unknown>')} failed, skipping: ${String((error && error.message) || error)}`)
      }
    }

    due.sort((a, b) => compareConfigSequence(a.config, b.config))

    const orderedGroups = []
    const lastAtPosition = new Map()
    for (const entry of due) {
      const previous = lastAtPosition.get(entry.config.position)
      const base = previous?.[0].config
      if (entry.config.mergeMode === 'merged' && base?.mergeMode === 'merged'
        && entry.config.sourceModuleId === base.sourceModuleId) previous.push(entry)
      else {
        const group = [entry]
        orderedGroups.push(group)
        lastAtPosition.set(entry.config.position, group)
      }
    }

    const planned = []
    for (const group of orderedGroups) {
      const base = group[0]
      const message = buildMessage(base.config, base.resolved, warnOnce, agent.session)
      if (group.length > 1) {
        message.content = group.flatMap((entry) => {
          if (Array.isArray(entry.resolved.content)) return entry.resolved.content
          return typeof entry.resolved.text === 'string' && entry.resolved.text.length > 0
            ? [{ type: 'text', text: entry.resolved.text }]
            : []
        })
        if (message.source !== null && typeof message.source === 'object') {
          message.source = { ...message.source, plugin: identityOf(base.config) }
        }
        for (const entry of group.slice(1)) {
          const requested = downgradeRole(entry.config, typeof entry.resolved.role === 'string' ? entry.resolved.role : entry.config.role, warnOnce)
          if (requested !== undefined && message.source.requestedRole === undefined) {
            message.source = { ...message.source, requestedRole: requested }
          }
        }
        if (new Set(group.map((entry) => entry.config.position)).size > 1) {
          warnOnce(`${name}: merged group mixes positions — using ${String(base.config.position)} from the first config`)
        }
      }
      planned.push({ position: base.config.position, message, group })
    }

    const markGroup = ({ group, message }) => {
      for (const entry of group) {
        scope.contextActivation.commit?.(entry.config)
        if (entry.record) {
          entry.record.result = 'included'
          options.placement?.inserted.set(message, group)
        }
      }
    }
    const beforeAll = planned.filter((item) => item.position === 'before-all')
    const afterUser = planned.filter((item) => item.position !== 'before-all' && item.position !== 'after-all')
    const afterAll = planned.filter((item) => item.position === 'after-all')
    if (beforeAll.length > 0) {
      const index = options.placement === undefined ? 0 : messages.findLastIndex(message => options.placement.beforeAll.has(message)) + 1
      messages.splice(index, 0, ...beforeAll.map((item) => item.message))
      for (const item of beforeAll) options.placement?.beforeAll.add(item.message)
      for (const item of beforeAll) markGroup(item)
      changed = true
    }
    const userIndex = userAnchorIndex(messages)
    if (afterUser.length > 0 && userIndex < 0) {
      warnOnce(`${name}: after-user config(s) ${afterUser.map((item) => item.group[0].config.id).join(', ')} skipped this batch — no user message anchor`)
    }
    if (afterUser.length > 0 && userIndex >= 0) {
      const last = options.placement === undefined ? -1 : messages.findLastIndex(message => options.placement.afterUser.has(message))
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
    warnOnce(`${name}: prompt config failed, skipping: ${String((error && error.message) || error)}`)
    return decision
  }
}

function effectivePromptConfigs(configs) {
  const list = configs.filter((config) => config !== undefined && config !== null)
  const claimedGroups = new Set()
  return list.filter((config) => {
    if (config.enabled === false) return false
    if (config.group !== undefined && config.exclusive === true) {
      if (claimedGroups.has(config.group)) return false
      claimedGroups.add(config.group)
    }
    return true
  })
}

export function applyPromptConfigSources(sources, options = {}) {
  if (!Array.isArray(sources) || sources.length === 0) return () => {}
  const ctx = sources[0].ctx
  if (sources.some(source => source.ctx !== ctx)) {
    throw new TypeError('prompt-tool: all pre-step sources in one apply call must share the same ctx')
  }
  const warnOnce = createWarnOnce(ctx, name)
  const selected = sources.map(source => ({ ...source, configs: effectivePromptConfigs(source.configs) }))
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
  const standalonePromotion = owner ?? fallbackPromotion
  let activePromotion = coordinatorPromotion ?? standalonePromotion
  let prepared = selected.map(source => ({ ...source, promotion: activePromotion }))
  let feedsPromotion = fallbackBacked && activePromotion === fallbackPromotion
  const releaseLayers = options.layers === false ? () => {} : wireLayers(ctx, selected.flatMap(source => source.configs)
    .filter(config => config.layer !== 'pre-step'), warnOnce, { agent: options.agent })
  const injectedMemo = new Map()
  const observerDisposer = ctx.on('session/event', (session, event) => {
    if (feedsPromotion) {
      activePromotion.main.observe(session, event)
      activePromotion.withSubagents.observe(session, event)
    }
    confirmDelivered(injectedMemo, session, event)
  })
  const prepend = options.prepend === true || prepared.some(source => source.configs.some(config => config.prepend === true))
  const registrations = new Map()
  let active = true
  const releaseRegistrations = () => {
    for (const dispose of registrations.values()) {
      try { dispose() } catch {}
    }
    registrations.clear()
  }
  const setOwner = (promotion) => {
    activePromotion = promotion
    feedsPromotion = fallbackBacked && promotion === fallbackPromotion
    prepared = selected.map(source => ({ ...source, promotion }))
  }
  const registerAll = (target) => {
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
