import {
  MAX_TRACKED_SESSIONS,
  getService,
  isDelegated,
  keepDisposer,
  matchesAudience,
  matchesModel,
  newMessageId,
  sessionState,
} from './shared.mjs'
import { pluginKind } from './source-kind.mjs'
import { INJECTION_LAYERS, KNOWN_STRATEGIES, SESSION_VARIABLES_DISABLED } from './schema.mjs'
import { interpolateVariables, stripUnresolvedRefs, RUNTIME_FACTS, runtimeFactValue, isReservedInterpolationName } from './interpolate.mjs'
import { renderTemplate, renderTemplateAsync } from './template-frame.mjs'
import { compareConfigSequence, compareTextPlacement } from './order.mjs'
import { ruleFrame, actionMatches, actionSoulReminder, recheckSoulReminder } from './conditions/evaluation.mjs'
import { modelOf } from './conditions/subject.mjs'
import { deferToolCatalog, toolCatalogNames, toolStepFor } from './tool-scope.mjs'
import { textRegistrationName, identityStampOf, actionStamp, injectedMessage, findActionDelivery } from './delivery.mjs'
import { createSectionPresentation } from './sections.mjs'

const name = 'prompt-config-engine'
const subagentEndDeliveries = new WeakMap()

function configText(config, registries, warnOnce, context, asynchronous = false) {
  const registry = registries.get(config)
  if (config.params?.templateEvaluation === true) {
    if (asynchronous) return renderTemplateAsync(config, context, { enabled: config[SESSION_VARIABLES_DISABLED] !== true, warn: warnOnce })
      .then(text => officialChannelText(text, `${config.layer} ${config.id}`, registry, warnOnce))
    try { return officialChannelText(renderTemplate(config, context, { enabled: config[SESSION_VARIABLES_DISABLED] !== true, warn: warnOnce }), `${config.layer} ${config.id}`, registry, warnOnce) }
    catch (error) { warnOnce(`${name}: template ${config.id} failed: ${String(error?.message ?? error)}`); return '' }
  }
  const snapshot = config[SESSION_VARIABLES_DISABLED] !== true && config.texts.some(text => text.includes('{{'))
    ? config.variableStore?.read(config.sourceModuleId, context) : undefined
  const variables = config[SESSION_VARIABLES_DISABLED] === true ? {} : snapshot?.effective ?? config.variables
  const literalKeys = new Set(Object.keys(snapshot?.session ?? {}))
  const text = config.texts
    .map((item, index) => interpolateVariables(item, variables, context?.agent?.session, registry?.protect, `${config.id}#${index}`, literalKeys))
    .filter((item) => item.length > 0)
    .join('\n\n')
  return officialChannelText(text, `${config.layer} ${config.id}`, registry, warnOnce)
}

const OFFICIAL_NAME_RE = /^[a-z][a-z0-9_]*$/
const NAME_REFERENCE_RE = /\{\{\s*([A-Za-z0-9_.\u4e00-\u9fff-]+)\s*\}\}/g

function shortHash(text) {
  let hash = 5381
  for (let index = 0; index < text.length; index += 1) hash = ((hash * 33) ^ text.charCodeAt(index)) >>> 0
  return hash.toString(36)
}

function officialAliasOf(name) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  return `sv_${slug.length > 0 ? `${slug}_` : ''}${shortHash(name)}`
}

function registerOfficialVariables(ctx, configs, warnOnce, keep, shared) {
  const registries = new Map(configs.map((config) => [config, { protect: new Set(), alias: new Map(), registered: new Set() }]))
  const systemPrompt = getService(ctx, 'systemPrompt')
  if (systemPrompt === undefined || typeof systemPrompt.variable !== 'function') return registries
  const references = new Map()
  const reserved = new Set()
  const facts = new Set()
  for (const config of configs) {
    if (config.params?.templateEvaluation === true || config.variableStore !== undefined) continue
    const referenced = new Set()
    for (const text of config.texts) {
      for (const match of String(text).matchAll(NAME_REFERENCE_RE)) referenced.add(match[1])
    }
    references.set(config, referenced)
    for (const name of referenced) {
      if (!Object.hasOwn(config.variables, name) && RUNTIME_FACTS.has(name.toLowerCase())) facts.add(name.toLowerCase())
      if (OFFICIAL_NAME_RE.test(name)) reserved.add(name)
    }
  }
  for (const fact of facts) reserved.add(fact)
  const bindings = shared?.bindings ?? new Map()
  const usedNames = shared?.usedNames ?? new Set()
  const retained = new Set()
  for (const [config, referenced] of references) {
    const registry = registries.get(config)
    for (const name of referenced) {
      const declared = Object.hasOwn(config.variables, name) || config.variableStore !== undefined && !isReservedInterpolationName(name)
      const isFact = !declared && RUNTIME_FACTS.has(name.toLowerCase())
      if (!declared && !isFact) continue
      let official = isFact ? name.toLowerCase() : OFFICIAL_NAME_RE.test(name) ? name : officialAliasOf(name)
      try {
        const signature = isFact ? `fact:${official}` : JSON.stringify([config.sourceModuleId, name, config.variableStore === undefined ? Object.entries(config.variables).sort(([a], [b]) => a.localeCompare(b)) : null])
        let binding = bindings.get(signature)
        if (binding === undefined) {
          if (usedNames.has(official) || (!isFact && facts.has(official)) || (official !== name && !isFact && reserved.has(official))) {
            const base = officialAliasOf(`${name}:${signature}`)
            official = base
            for (let suffix = 1; usedNames.has(official) || reserved.has(official); suffix++) official = `${base}_${suffix}`
          }
          usedNames.add(official)
          const source = isFact ? name.toLowerCase() : name
          const variablesDisabled = config[SESSION_VARIABLES_DISABLED] === true
          const release = systemPrompt.variable(official, (context) => {
            const session = context?.agent?.session
            const snapshot = variablesDisabled ? undefined : config.variableStore?.read(config.sourceModuleId, context)
            const variables = variablesDisabled ? {} : snapshot?.effective ?? config.variables
            const value = Object.hasOwn(variables, source) ? String(variables[source]) : runtimeFactValue(source, session) ?? ''
            const expanded = Object.hasOwn(snapshot?.session ?? {}, source) ? value
              : interpolateVariables(value, variables, session, undefined, `variable:${config.sourceModuleId}:${config.id}:${name}`, new Set(Object.keys(snapshot?.session ?? {})))
            return officialChannelText(expanded, `variable ${official}`, { alias: new Map(), registered: new Set() }, warnOnce)
          })
          binding = { name: official, release, refs: 0 }
          bindings.set(signature, binding)
        }
        if (!retained.has(signature)) {
          retained.add(signature)
          binding.refs++
          keep(() => {
            if (--binding.refs > 0) return
            bindings.delete(signature)
            usedNames.delete(binding.name)
            binding.release?.()
          }, `${name}: official prompt variable ${binding.name}`)
        }
        registry.registered.add(binding.name)
        registry.protect.add(name)
        if (binding.name !== name) registry.alias.set(name, binding.name)
      } catch (error) {
        warnOnce(`${name}: 官方 prompt 变量 ${official} 注册失败，该引用退回静态解析：${String(error?.message ?? error)}`)
      }
    }
  }
  return registries
}

function rewriteOfficialAliases(text, alias) {
  if (alias.size === 0) return text
  return text.replace(NAME_REFERENCE_RE, (whole, name) => alias.has(name) ? `{{${alias.get(name)}}}` : whole)
}

export function matchesAgentScope(config, agent, payload) {
  if (config.audience != null && agent?.session == null) return false
  if (!matchesAudience(config.audience, isDelegated(agent?.session) ? 'subagent' : 'main')) return false
  return matchesModel(config.modelScope, modelOf(payload, agent))
}

function officialChannelText(text, label, registry, warnOnce) {
  const result = stripUnresolvedRefs(rewriteOfficialAliases(text, registry.alias), registry.registered)
  if (result.stripped.length > 0) {
    const samples = [...new Set(result.stripped)].slice(0, 3).join(' ')
    warnOnce(`${name}: ${label} 剥离了 ${result.stripped.length} 处无法解析的引用（${samples}）——请在模板变量里登记，或改用本项目宏语法 {{roll::1d6}}`)
  }
  return result.text
}

function textLayerGroups(configs) {
  const sorted = [...configs].sort(compareTextPlacement)
  const groups = []
  for (const config of sorted) {
    const previous = groups.at(-1)
    const base = previous?.[0]
    if (config.mergeMode === 'merged' && base?.mergeMode === 'merged'
      && config.sourceModuleId === base.sourceModuleId
      && (config.params?.complete === true) === (base.params?.complete === true)
      && (config.params?.suppressRuntimeContext === true) === (base.params?.suppressRuntimeContext === true)
      && config.runtimePoint?.waterfallPosition === base.runtimePoint?.waterfallPosition
      && config.position === base.position && config.order === base.order) previous.push(config)
    else groups.push([config])
  }
  return groups
}

function wireSystemSections(ctx, configs, registry, warnOnce, keep, ordered, sourceError) {
  const systemPrompt = getService(ctx, 'systemPrompt')
  if (systemPrompt === undefined || typeof systemPrompt.section !== 'function') {
    if (configs.length > 0) warnOnce(`${name}: systemPrompt service unavailable — system-section configs skipped`)
    return
  }
  for (const group of textLayerGroups(configs)) {
    const base = group[0]
    try {
      const dynamic = group.some((config) => config.audience != null || config.modelScope != null && config.modelScope !== 'all' || config.params?.templateEvaluation === true || config.variableStore !== undefined
        || config.texts.some(text => /\{\{\s*(?:random|pick|roll|chance)(?=\s|:|\})/i.test(text)))
      const groupText = dynamic ? '' : group.map((config) => configText(config, registry, warnOnce)).filter((item) => item.length > 0).join('\n\n')
      if (!dynamic && groupText.length === 0) continue
      const text = dynamic
        ? (context) => group
              .filter((config) => matchesAgentScope(config, context?.agent, context))
              .map((config) => configText(config, registry, warnOnce, context))
              .filter((item) => item.length > 0)
              .join('\n\n')
        : groupText
      const entryName = textRegistrationName(base, 'sectionName')
      keep(systemPrompt.section({
        name: entryName,
        order: base.order,
        text,
        ...(base.params?.complete === true ? { complete: true } : {}),
      }), `${name}: section ${base.id}`)
      ordered.sections.push(orderedEntry(entryName, base))
      if (base.params?.suppressRuntimeContext === true) {
        keep(systemPrompt.suppressRuntimeContext(), `${name}: suppressRuntimeContext ${base.id}`)
      }
    } catch (error) {
      if (sourceError !== undefined) throw sourceError(error, base.sourceModuleId)
      warnOnce(`${name}: system-section config ${base.id} failed: ${String(error?.message ?? error)}`)
    }
  }
}

async function resolvedContextText(ctx, config, context, registry, warnOnce) {
  const agent = context.agent
  const session = agent?.session
  const resolved = await config.resolve({ ...context, ctx, agent, session, toolCatalogNames: toolCatalogNames(context), signal: context.signal, decision: { kind: 'ok', messages: [] }, messages: [] })
  if (context.signal?.aborted || resolved == null) return ''
  if (config.fill === 'soul-self') return resolved.text ?? ''
  const snapshot = config[SESSION_VARIABLES_DISABLED] === true ? undefined : config.variableStore?.read(config.sourceModuleId, context)
  const declared = config[SESSION_VARIABLES_DISABLED] === true ? {} : config.variables ?? {}
  const variables = { ...declared, ...snapshot?.effective, ...(resolved.variables !== null && typeof resolved.variables === 'object' ? resolved.variables : {}) }
  const literalKeys = new Set(Object.keys(snapshot?.session ?? {}).filter(key => !Object.hasOwn(resolved.variables ?? {}, key)))
  if (config.params?.templateEvaluation === true) {
    const texts = config.texts.length ? config.texts : [resolved.text ?? '']
    return officialChannelText(await renderTemplateAsync({ ...config, texts }, context, { enabled: config[SESSION_VARIABLES_DISABLED] !== true, warn: warnOnce }), `runtime-context ${config.id}`, registry, warnOnce)
  }
  const rendered = config.texts.length > 0 ? interpolateVariables(config.texts.join('\n\n'), variables, session, undefined, config.id, literalKeys)
    : typeof resolved.text === 'string' ? interpolateVariables(resolved.text, variables, session, undefined, config.id, literalKeys) : ''
  return officialChannelText(rendered, `runtime-context ${config.id}`, registry, warnOnce)
}

function contextHolder() {
  const holders = new WeakMap()
  const shared = { text: '' }
  return context => {
    const step = toolStepFor(context)
    if (step === null) return { text: '' }
    const key = step ?? context?.agent
    if (key == null) return shared
    let holder = holders.get(key)
    if (holder === undefined) holders.set(key, holder = { text: '' })
    return holder
  }
}

function wireRuleTextContributions(ctx, configs, registry, warnOnce, keep, on, ordered, sourceError) {
  if (!configs.length) return []
  const systemPrompt = getService(ctx, 'systemPrompt')
  if (systemPrompt === undefined) { warnOnce(`${name}: systemPrompt unavailable`); return [] }
  const variable = `pt_rule_${newMessageId('text').replace(/[^a-z0-9_]/gi, '_').toLowerCase()}`
  const marker = `{{${variable}}}`
  keep(systemPrompt.variable(variable, () => ''), `${name}: conditional text marker`)
  const bindings = []
  for (const layer of ['system-section', 'runtime-context']) for (const group of textLayerGroups(configs.filter(config => config.layer === layer))) {
    const section = layer === 'system-section'
    const base = group[0]
    const entryName = textRegistrationName(base, section ? 'sectionName' : 'contextName')
    const holderOf = section ? undefined : contextHolder()
    try {
      keep(systemPrompt[section ? 'section' : 'context']({
        name: entryName,
        order: base.order,
        text: section ? marker : (context) => holderOf(context).text,
        ...group.some(config => config.fill === 'soul-self') ? { interpolate: false } : {},
      }), `${name}: conditional ${entryName}`)
    } catch (error) { throw sourceError === undefined ? error : sourceError(error, base.sourceModuleId) }
    bindings.push({ group, name: entryName, collection: section ? 'sections' : 'contexts', holderOf })
    ordered[section ? 'sections' : 'contexts'].push(orderedEntry(entryName, base))
  }
  let active = true
  keep(() => { active = false }, `${name}: conditional text lifecycle`)
  const capture = replacements => Object.assign(async (assembly, context, next, invocation) => {
    const frame = invocation ?? ruleFrame('system-prompt/assemble', [assembly, context], warnOnce)
    for (const binding of bindings) {
      const entry = binding.collection === 'sections'
        ? assembly.sections.find(item => item.name === binding.name && item.text === marker)
        : assembly.contexts.find(item => item.name === binding.name)
      if (entry === undefined) continue
      const holder = binding.holderOf === undefined ? undefined : binding.holderOf(context)
      entry.text = ''
      if (holder !== undefined) holder.text = ''
      const blocks = []
      const publish = (final = assembly) => {
        if (!active || context.signal?.aborted) return
        const target = final[binding.collection].find(item => item.name === binding.name)
        if (target === undefined) return
        target.text = blocks.map(block => block.text).filter(Boolean).join('\n\n')
        if (holder !== undefined) holder.text = target.text
      }
      for (const original of binding.group) {
        const config = replacements?.get(original.runtimeRegistration) ?? original
        if (!active || context.signal?.aborted || !actionMatches(config, frame) || !matchesAgentScope(config, context.agent, frame.subject)) continue
        const block = { text: '' }
        blocks.push(block)
        const render = async (final) => {
          try {
            const reminder = actionSoulReminder(config, frame)
            const text = config.layer === 'runtime-context' && (config.strategy === 'placeholder' || !KNOWN_STRATEGIES.has(config.strategy))
              ? await resolvedContextText(ctx, config, context, registry.get(original), warnOnce)
              : await configText(original, registry, warnOnce, context, true)
            if (!recheckSoulReminder(config, frame, reminder)) return
            if (text.length) {
              const stamp = reminder === undefined ? '' : `\n<!-- soul-reminder:${Buffer.from(JSON.stringify({ moduleId: config.sourceModuleId, sessionId: context.agent.session.id, pendingVersion: reminder.pendingVersion, epoch: reminder.epoch })).toString('base64')} -->`
              block.text = text + stamp
            }
          } catch (error) { warnOnce(`${name}: rule text ${config.id} failed: ${String(error?.message ?? error)}`) }
          publish(final)
        }
        if (config.fill === 'tool-catalog' && deferToolCatalog(context, render)) continue
        await render()
      }
      publish()
    }
    return next()
  }, { capture })
  return [on('system-prompt/assemble', capture())]
}

function wireRuntimeContexts(ctx, configs, registry, warnOnce, keep, on, ordered, sourceError) {
  const disposers = []
  const systemPrompt = getService(ctx, 'systemPrompt')
  if (systemPrompt === undefined || typeof systemPrompt.context !== 'function') {
    if (configs.length > 0) warnOnce(`${name}: systemPrompt service unavailable — runtime-context configs skipped`)
    return disposers
  }
  const needsResolver = (config) => config.strategy === 'placeholder' || !KNOWN_STRATEGIES.has(config.strategy)
  const staticConfigs = configs.filter((config) => !needsResolver(config))
  for (const group of textLayerGroups(staticConfigs)) {
    const base = group[0]
    try {
      const dynamic = group.some(config => config.audience != null || config.modelScope != null && config.modelScope !== 'all' || config.params?.templateEvaluation === true || config.variableStore !== undefined
        || config.texts.some(text => /\{\{\s*(?:random|pick|roll|chance)(?=\s|:|\})/i.test(text)))
      const render = context => group.filter(config => matchesAgentScope(config, context?.agent, context))
        .map(config => configText(config, registry, warnOnce, context)).filter(item => item.length > 0).join('\n\n')
      const text = dynamic ? render : render()
      if (!dynamic && text.length === 0) continue
      const entryName = textRegistrationName(base, 'contextName')
      keep(systemPrompt.context({
        name: entryName,
        order: base.order,
        text,
      }), `${name}: context ${base.id}`)
      ordered.contexts.push(orderedEntry(entryName, base))
    } catch (error) {
      if (sourceError !== undefined) throw sourceError(error, base.sourceModuleId)
      if (base.linkedDelivery) throw error
      warnOnce(`${name}: runtime-context config ${base.id} failed: ${String(error?.message ?? error)}`)
    }
  }
  const placeholders = configs.filter(needsResolver)
    .sort(compareTextPlacement)
  if (placeholders.length === 0) return disposers
  const registered = new Map()
  let active = true
  keep(() => { active = false }, `${name}: runtime-context lifecycle`)
  for (const config of placeholders) {
    try {
      const contextName = textRegistrationName(config, 'contextName')
      const holderOf = contextHolder()
      keep(systemPrompt.context({
        name: contextName,
        order: config.order,
        text: (context) => holderOf(context).text,
        ...config.fill === 'soul-self' ? { interpolate: false } : {},
      }), `${name}: context ${config.id}`)
      registered.set(contextName, { config, holderOf })
      ordered.contexts.push(orderedEntry(contextName, config))
    } catch (error) {
      if (sourceError !== undefined) throw sourceError(error, config.sourceModuleId)
      warnOnce(`${name}: runtime-context placeholder ${config.id} failed: ${String(error?.message ?? error)}`)
    }
  }
  disposers.push(on('system-prompt/assemble', async (assembly, context, next) => {
    const entries = assembly.contexts.filter(entry => registered.has(entry.name))
    for (const entry of entries) {
      const { config, holderOf } = registered.get(entry.name)
      const holder = holderOf(context)
      entry.text = ''
      holder.text = ''
      if (!active || context.signal?.aborted || !matchesAgentScope(config, context.agent, context)) continue
      const render = async (final = assembly) => { try {
        const text = await resolvedContextText(ctx, config, context, registry.get(config), warnOnce)
        const target = final.contexts.find(item => item.name === entry.name)
        if (active && !context.signal?.aborted && target !== undefined) { target.text = text; holder.text = text }
      } catch (error) {
        warnOnce(`${name}: runtime-context ${config.id} resolve failed: ${String(error?.message ?? error)}`)
      } }
      if (config.fill === 'tool-catalog' && deferToolCatalog(context, render)) continue
      await render()
    }
    if (!active || context.signal?.aborted) for (const entry of entries) entry.text = ''
    return next()
  }))
  return disposers
}

/**
 * `kind` 必须是**生产者名**而不是裸 `plugin`：会话格式 v4 把 `{ kind: 'plugin', plugin }`
 * 列为退役包装并直接拒绝（`dsh-session-format-v3-to-v4` 的 `assertV4MessageSources` /
 * `assertV4SourceRowAdmission` 一律抛 `format v4 message requires a producer-owned source kind`），
 * 迁移只在读旧日志时把 `plugin` 折进 kind。写 `kind: 'plugin'` 会让本次 splice 被 codec
 * 拒绝、连 `agent/inbox/spliced` 都落不了盘——子代理启动因此整段失败。
 */
export function pluginMessage(prefix, text, summary) {
  return {
    id: newMessageId(prefix),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: pluginKind(name), plugin: name, form: 'notice', summary },
  }
}

function layerText(config, agent, warnOnce) {
  try {
    if (config.params?.templateEvaluation === true) return renderTemplate(config, { agent }, { enabled: config[SESSION_VARIABLES_DISABLED] !== true, warn: warnOnce })
    const snapshot = config[SESSION_VARIABLES_DISABLED] === true ? undefined : config.variableStore?.read(config.sourceModuleId, { agent })
    const variables = config[SESSION_VARIABLES_DISABLED] === true ? {} : snapshot?.effective ?? config.variables
    const literalKeys = new Set(Object.keys(snapshot?.session ?? {}))
    return config.texts
      .map((item, index) => interpolateVariables(item, variables, agent?.session, undefined, `${config.sourceModuleId}:${config.id}#${index}`, literalKeys))
      .filter((item) => item.length > 0)
      .join('\n\n')
  } catch (error) {
    warnOnce(`${name}: ${config.layer} ${config.id} text failed: ${String(error?.message ?? error)}`)
    return ''
  }
}

export const TURN_STOP_MAX_PER_TURN = 1
export const TURN_STOP_MAX_PER_SESSION = 3

export const TURN_STOP_MAX_TRACKED_TURNS = 8

export function createTurnStopBudget() {
  const state = sessionState(undefined, () => ({ turns: new Map(), total: 0 }))

  const stateOf = (sessionId, turn) => {
    const entry = state.get({ id: sessionId }) ?? { turns: new Map(), total: 0 }
    if (!Number.isFinite(turn)) return entry
    if (!entry.turns.has(turn) && entry.turns.size >= TURN_STOP_MAX_TRACKED_TURNS) {
      const oldest = [...entry.turns.keys()].sort((a, b) => a - b)
      for (const key of oldest.slice(0, entry.turns.size - TURN_STOP_MAX_TRACKED_TURNS + 1)) entry.turns.delete(key)
    }
    if (!entry.turns.has(turn)) entry.turns.set(turn, 0)
    return entry
  }

  return {
    entry: (sessionId, turn) => stateOf(sessionId, turn),
    available: (entry, turn) => {
      const turnCount = Number.isFinite(turn) ? (entry.turns.get(turn) ?? 0) : 0
      return turnCount < TURN_STOP_MAX_PER_TURN && entry.total < TURN_STOP_MAX_PER_SESSION
    },
    claim: (entry, turn) => {
      if (Number.isFinite(turn)) entry.turns.set(turn, (entry.turns.get(turn) ?? 0) + 1)
      entry.total += 1
    },
  }
}

function wireTurnStops(ctx, configs, warnOnce, on, turnStopBudgets) {
  const disposers = []
  if (configs.length === 0) return disposers
  const budgets = turnStopBudgets ?? new Map()

  for (const config of configs) {
    const source = config.sourceModuleId ?? ''
    if (!budgets.has(source)) budgets.set(source, createTurnStopBudget())
    const budget = budgets.get(source)
    disposers.push(on('agent/turn-stopping', (payload = {}, _next, invocation) => {
      const { agent, turn } = payload
      try {
        if (payload.signal?.aborted) return
        if (!actionMatches(config, invocation ?? ruleFrame('agent/turn-stopping', [payload], warnOnce))) return
        const session = agent?.session
        if (session?.id === undefined || typeof agent.steer !== 'function') return
        if (!matchesAgentScope(config, agent, payload)) return
        if (config.dedupe === 'session' && (config.linkedDelivery ? findActionDelivery(session, config) : injectedMessage(config, session))) return
        const entry = budget.entry(session.id, turn)
        if (!budget.available(entry, turn)) return
        const text = layerText(config, agent, warnOnce)
        if (text.length === 0) return
        budget.claim(entry, turn)
        const message = pluginMessage(`turn-stop-${config.id}`, text, `turn-stop ${config.id}`)
        agent.steer({ ...message, source: { ...message.source, ...identityStampOf(config), ...actionStamp(config, session) } })
      } catch (error) {
        warnOnce(`${name}: turn-stop config ${config.id} failed: ${String(error?.message ?? error)}`)
      }
    }))
  }
  return disposers
}

function mainSessionForChild(ctx, id) {
  const agents = getService(ctx, 'agents')
  const sessions = getService(ctx, 'sessions')
  const visited = new Set()
  let session = agents?.get?.(id)?.session ?? sessions?.get?.(id)
  if (session?.header?.origin === 'side' || (session?.header?.origin !== 'subagent' && !isDelegated(session))) return undefined
  while (session !== undefined) {
    const sessionId = session.id ?? session.header?.id
    if (typeof sessionId !== 'string' || visited.has(sessionId)) return undefined
    visited.add(sessionId)
    const origin = session.header?.origin
    if (origin === 'side' || (origin !== 'subagent' && !isDelegated(session))) return sessionId
    const parentId = session.header?.parentSession
    if (parentId === undefined) return undefined
    session = agents?.get?.(parentId)?.session ?? sessions?.get?.(parentId)
  }
}

function wireSubagentEvents(ctx, configs, warnOnce, on) {
  const disposers = []
  const startConfigs = configs.filter((config) => config.layer === 'subagent-start')
  const endConfigs = configs.filter((config) => config.layer === 'subagent-end')
  const runs = new Map()
  if (endConfigs.length > 0) {
    disposers.push(ctx.on('subagent/start', (info) => {
      if (typeof info?.runId !== 'string' || typeof info?.id !== 'string') return
      const child = getService(ctx, 'agents')?.get?.(info.id)
      const session = child?.session ?? getService(ctx, 'sessions')?.get?.(info.id)
      if (session === undefined) return
      const mainId = mainSessionForChild(ctx, info.id)
      if (runs.size >= MAX_TRACKED_SESSIONS) runs.delete(runs.keys().next().value)
      runs.set(info.runId, { id: info.id, mainId, agent: child, session, model: modelOf(info, child) })
    }))
    const clearRuns = () => runs.clear()
    disposers.push(clearRuns)
    ctx.effect?.(() => clearRuns)
  }
  if (startConfigs.length > 0) {
    disposers.push(on('subagent/start', (info, _next, invocation) => {
      try {
        const child = getService(ctx, 'agents')?.get?.(info?.id)
        if (child === undefined) return
        const frame = invocation ?? ruleFrame('subagent/start', [info], warnOnce, ctx)
        frame.subject.agent = child
        for (const config of startConfigs) {
          if (!actionMatches(config, frame)) continue
          if (!matchesAgentScope(config, child, frame.subject)) continue
          if (typeof child.inject !== 'function') continue
          const text = layerText(config, child, warnOnce)
          if (text.length === 0) continue
          child.inject(pluginMessage(`subagent-start-${config.id}`, text, `subagent-start ${config.id}`))
        }
      } catch (error) {
        warnOnce(`${name}: subagent-start failed: ${String(error?.message ?? error)}`)
      }
    }))
  }
  if (endConfigs.length > 0) {
    disposers.push(on('subagent/end', (info, _next, invocation) => {
      try {
        const child = getService(ctx, 'agents')?.get?.(info?.id)
        const recorded = runs.get(info?.runId)
        runs.delete(info?.runId)
        if (recorded !== undefined && recorded.id !== info?.id) return
        const frame = invocation ?? ruleFrame('subagent/end', [info], warnOnce, ctx)
        frame.subject.agent = child ?? recorded?.agent
        frame.subject.session = child?.session ?? recorded?.session ?? getService(ctx, 'sessions')?.get?.(info?.id)
        if (child === undefined) frame.subject.model = modelOf(info, { options: { model: recorded?.model } })
        for (const config of endConfigs) {
          if (!actionMatches(config, frame)) continue
          if (!matchesModel(config.modelScope, modelOf(frame.subject))) continue
          if (config.params?.action !== 'inject-main') {
            ctx.logger?.info?.(`${name}: subagent-end ${config.id} matched (observe only)`)
            continue
          }
          if (typeof info?.runId !== 'string' || info.runId.length === 0) continue
          const mainId = recorded?.mainId ?? mainSessionForChild(ctx, info?.id)
          const main = mainId === undefined ? undefined : getService(ctx, 'agents')?.get?.(mainId)
          if (main?.session === undefined || typeof main.inject !== 'function') {
            warnOnce(`${name}: subagent-end ${config.id} has no live main session`)
            continue
          }
          const text = layerText(config, main, warnOnce)
          if (text.length === 0) continue
          let delivered = subagentEndDeliveries.get(main.session)
          if (delivered === undefined) { delivered = new Map(); subagentEndDeliveries.set(main.session, delivered) }
          const key = `${info.runId}:${config.id}`
          if (delivered.has(key)) continue
          if (delivered.size >= MAX_TRACKED_SESSIONS) delivered.delete(delivered.keys().next().value)
          delivered.set(key, true)
          main.inject(pluginMessage(`subagent-end-${config.id}`, text, `subagent-end ${config.id}`))
        }
      } catch (error) {
        warnOnce(`${name}: subagent-end failed: ${String(error?.message ?? error)}`)
      }
    }))
  }
  return disposers
}

function orderedEntry(name, config) {
  return { name, sequence: config.sequence ?? config.order ?? 0, order: config.order ?? 0 }
}

function orderedNamesOf(entries) {
  return [...new Set([...entries]
    .sort((left, right) => left.sequence - right.sequence || (left.order ?? 0) - (right.order ?? 0))
    .map((entry) => entry.name))]
}

function registerDeliveryOrder(ctx, keep, collection, names) {
  if (typeof names !== 'function' && names.length < 2) return
  keep(ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const rank = new Map((typeof names === 'function' ? names() : names).map((entryName, index) => [entryName, index]))
    const result = await next()
    const list = result?.[collection]
    if (!Array.isArray(list)) return result
    const slots = []
    for (let index = 0; index < list.length; index++) {
      if (rank.has(list[index]?.name)) slots.push(index)
    }
    if (slots.length < 2) return result
    const ordered = slots.map((index) => list[index]).sort((left, right) => rank.get(left.name) - rank.get(right.name))
    if (slots.every((slot, index) => list[slot] === ordered[index])) return result
    const nextList = [...list]
    slots.forEach((slot, index) => { nextList[slot] = ordered[index] })
    return { ...result, [collection]: nextList }
  }, { prepend: true }), `${name}: ${collection} order`)
}

export function wireLayers(ctx, configs, warnOnce, options = {}) {
  configs = configs.filter(config => {
    if (config.layer !== 'system-section' || config.audience == null
      || config.params?.complete !== true && config.params?.suppressRuntimeContext !== true) return true
    if (options.agent?.session === undefined) throw new TypeError(`${name}: fixed system-section ${config.id} with audience requires an explicit Agent in options.agent`)
    return matchesAudience(config.audience, isDelegated(options.agent.session) ? 'subagent' : 'main')
  })
  configs = [...configs].sort(compareConfigSequence)
  for (const config of configs) {
    if (!INJECTION_LAYERS.includes(config.layer)) warnOnce(`${name}: ${config.id}: layer ${String(config.layer)} 没有注入通道，已跳过（工具链的裁决请用 decision / append-context）`)
  }
  const owned = []
  const keep = (dispose, label) => {
    if (typeof dispose !== 'function') return
    let active = true
    const release = () => { if (active) { active = false; dispose() } }
    owned.push(release); keepDisposer(ctx, release, label)
    return release
  }
  const on = (...args) => keep((options.on ?? ((...values) => ctx.on(...values)))(...args), `${name}: ${args[0]}`)
  const dispose = () => {
    for (const release of owned.splice(0).reverse()) { try { release() } catch {} }
  }
  try {
    const ordered = options.ordered ?? { sections: [], contexts: [] }
    const registry = registerOfficialVariables(ctx, configs.filter((config) => config.layer === 'system-section' || config.layer === 'runtime-context'), warnOnce, keep, options.sharedVariables)
    const conditional = configs.filter(config => ['system-section', 'runtime-context'].includes(config.layer)
      && (typeof config.rule?.when === 'function' || typeof config.actionWhen === 'function'
        || (config.rule !== undefined || config.params?.templateEvaluation === true) && config.params?.complete !== true && config.params?.suppressRuntimeContext !== true))
    const regular = configs.filter(config => !conditional.includes(config))
    wireSystemSections(ctx, regular.filter((config) => config.layer === 'system-section'), registry, warnOnce, keep, ordered, options.sourceError)
    wireRuntimeContexts(ctx, regular.filter((config) => config.layer === 'runtime-context'), registry, warnOnce, keep, on, ordered, options.sourceError)
    wireRuleTextContributions(ctx, conditional, registry, warnOnce, keep, on, ordered, options.sourceError)
    wireTurnStops(ctx, configs.filter((config) => config.layer === 'turn-stop'), warnOnce, on, options.turnStopBudgets)
    wireSubagentEvents(ctx, configs.filter((config) => config.layer === 'subagent-start' || config.layer === 'subagent-end'), warnOnce, on)
    if (options.deliveryOrder !== false) {
      const names = orderedNamesOf(ordered.sections)
      if (names.length > 1) {
        const sections = createSectionPresentation(ctx, () => names)
        sections.bind()
        keep(() => sections.dispose(), `${name}: sections order`)
      }
      registerDeliveryOrder(ctx, keep, 'contexts', orderedNamesOf(ordered.contexts))
    }
    return dispose
  } catch (error) {
    dispose()
    throw error
  }
}

export function createLayerRuntime(ctx, warnOnce, options = {}) {
  let records = []
  let sectionNames = []
  let active = true
  const listeners = []
  const sharedVariables = { bindings: new Map(), usedNames: new Set() }
  const keep = release => { listeners.push(release) }
  try {
    registerDeliveryOrder(ctx, keep, 'contexts', () => orderedNamesOf(records.flatMap(record => record.ordered.contexts)))
  } catch (error) {
    for (const release of listeners.reverse()) release()
    throw error
  }
  const groupsOf = configs => {
    const groups = []
    for (const layer of ['system-section', 'runtime-context']) {
      const selected = configs.filter(config => config.layer === layer)
      const conditional = selected.filter(config => typeof config.rule?.when === 'function' || typeof config.actionWhen === 'function'
        || (config.rule !== undefined || config.params?.templateEvaluation === true) && config.params?.complete !== true && config.params?.suppressRuntimeContext !== true)
      const conditionalSet = new Set(conditional)
      const regular = selected.filter(config => !conditionalSet.has(config))
      groups.push(...textLayerGroups(conditional))
      if (layer === 'system-section') groups.push(...textLayerGroups(regular))
      else {
        const resolver = regular.filter(config => config.strategy === 'placeholder' || !KNOWN_STRATEGIES.has(config.strategy))
        const resolverSet = new Set(resolver)
        groups.push(...textLayerGroups(regular.filter(config => !resolverSet.has(config))), ...resolver.map(config => [config]))
      }
    }
    const other = configs.filter(config => !['system-section', 'runtime-context'].includes(config.layer))
    return [...groups, ...other.map(config => [config])]
  }
  const mount = configs => {
    const ordered = { sections: [], contexts: [] }
    const handlers = []
    const dispose = wireLayers(ctx, configs, warnOnce, {
      ...options, sharedVariables, ordered, deliveryOrder: false,
      on(channel, handler) { handlers.push({ channel, handler, config: configs[0] }); return () => {} },
    })
    return { configs, ordered, handlers, dispose }
  }
  const registration = config => config.runtimeRegistration ?? config
  return {
    replace(configs) {
      if (!active) throw new Error('rule text runtime disposed')
      const groups = groupsOf(configs)
      const byFirst = new Map(records.map(record => [registration(record.configs[0]), record]))
      const retained = groups.map(group => {
        const record = byFirst.get(registration(group[0]))
        return record?.configs.length === group.length && group.every((config, index) =>
          registration(record.configs[index]) === registration(config) && record.configs[index].sourceModuleId === config.sourceModuleId) ? record : undefined
      })
      const retainedSet = new Set(retained)
      const removed = records.filter(record => !retainedSet.has(record))
      for (const record of removed) record.dispose()
      const created = []
      try {
        records = groups.map((group, index) => {
          const prior = retained[index]
          if (prior) {
            if (group.every((config, i) => config === prior.configs[i])) return prior
            const replacements = new Map(group.map(config => [registration(config), config]))
            const handlers = prior.handlers.map(({ channel, handler }) => ({
              channel, config: group[0], handler: handler.capture?.(replacements) ?? handler,
            }))
            return { ...prior, configs: group, handlers }
          }
          const record = mount(group)
          created.push(record)
          return record
        })
        sectionNames = orderedNamesOf(records.flatMap(record => record.ordered.sections))
      } catch (error) {
        for (const record of created.reverse()) record.dispose()
        const old = records
        records = old.filter(record => !removed.includes(record))
        for (const record of removed) records.push(mount(record.configs))
        throw error
      }
    },
    commit(configs) {
      if (!options.turnStopBudgets?.size) return
      const owners = new Set(configs.map(config => config.sourceModuleId ?? ''))
      for (const owner of options.turnStopBudgets.keys()) if (!owners.has(owner)) options.turnStopBudgets.delete(owner)
    },
    entries: () => records.flatMap(record => record.handlers),
    sectionNames: () => sectionNames,
    dispose() {
      if (!active) return
      active = false
      for (const record of records.splice(0).reverse()) record.dispose()
      for (const release of listeners.splice(0).reverse()) release()
    },
  }
}
