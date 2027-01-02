import {
  MAX_TRACKED_SESSIONS,
  getService,
  isDelegated,
  keepDisposer,
  matchesAudience,
  matchesModel,
  newMessageId,
  sessionState,
} from './shared.ts'
import { INJECTION_LAYERS, KNOWN_STRATEGIES, SESSION_VARIABLES_DISABLED } from './schema.ts'
import { interpolateVariables, stripUnresolvedRefs, RUNTIME_FACTS, runtimeFactValue, isReservedInterpolationName } from './interpolate.ts'
import { renderTemplate, renderTemplateAsync } from './template-frame.ts'
import { compareConfigSequence, compareTextPlacement } from './order.ts'
import { ruleFrame, actionMatches, actionMemoryReminder, recheckMemoryReminder } from './conditions/evaluation.ts'
import { modelOf } from './conditions/subject.ts'
import { deferToolCatalog, toolCatalogNames, toolStepFor } from './tool-scope.ts'
import { PROMPT_SOURCE, textRegistrationName, identityStampOf, injectedMessage, notice, ruleSummary, type RuleDelivery } from './delivery.ts'
import { createSectionPresentation, sectionPreview } from './sections.ts'
import { carrierKeyOf } from '@deepseek-ai/dsh-scope'

import type { Context, Events as HostEvents } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { AssembleContext, PromptPresentation } from '@deepseek-ai/dsh-system-prompt'
import type { PromptConfig } from './compile/prompt-config.ts'
import type { WarnOnce } from './shared.ts'
import type { RuleFrame } from './conditions/evaluation.ts'

type NoticeSource = Partial<RuleDelivery> & { kind?: string; plugin?: string; memoryLedgerReceipt?: true }
type NoticeFields = ReturnType<typeof notice> & NoticeSource

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    [PROMPT_SOURCE]: NoticeFields & { kind: typeof PROMPT_SOURCE }
    [key: `plugin:${string}`]: NoticeFields & { kind: `plugin:${string}` }
  }
}

type PluginNotice = Extract<UserMessage['source'], { kind: typeof PROMPT_SOURCE | `plugin:${string}` }>

type Release = () => void
type Keep = (release: Release, label: string) => Release
type SourceError = (error: unknown, moduleId?: string) => Error
interface Registry { protect: Set<string>; alias: Map<string, string>; registered: Set<string> }
type Registries = Map<PromptConfig, Registry>
type Binding = { name: string; release: Release; refs: number }
type Shared = { bindings: Map<string, Binding>; usedNames: Set<string> }
type OrderEntry = { name: string; config: PromptConfig }
type Order = { sections: OrderEntry[]; contexts: OrderEntry[] }
type Turn = { turns: Map<number, number>; total: number }
type Budgets = Map<string, ReturnType<typeof createTurnStopBudget>>
type Replacements = Map<symbol | PromptConfig, PromptConfig>
type Assemble = (assembly: PromptPresentation, context: AssembleContext, next: () => Promise<PromptPresentation>, invocation?: RuleFrame) => Promise<PromptPresentation>
type SessionId = Agent['session']['id']
type ChildEvent = Parameters<HostEvents['subagent/start']>[0]
type ChildHandler = (info: ChildEvent, next?: unknown, invocation?: RuleFrame) => void
type Capturable<T> = T & { capture?: (replacements: Replacements) => T }
interface Events {
  'system-prompt/assemble': Capturable<Assemble>
  'agent/turn-stopping': (payload: { agent: Agent; turn: number; signal?: AbortSignal }, next?: unknown, invocation?: RuleFrame) => void
  'subagent/start': ChildHandler
  'subagent/end': Capturable<ChildHandler>
}
type On = <K extends keyof Events>(channel: K, handler: Events[K]) => Release
type LayerContext = Context & { on: On }
interface Options {
  agent?: Agent
  turnStopBudgets?: Budgets
  sourceError?: SourceError
  sharedVariables?: Shared
  deliveryOrder?: boolean
  ordered?: Order
  on?: On
}

const name = 'prompt-config-engine'
const subagentEndDeliveries = new WeakMap<Agent['session'], Map<string, true>>()

function configText(config: PromptConfig, registries: Registries, warnOnce: WarnOnce, context?: AssembleContext): string
function configText(config: PromptConfig, registries: Registries, warnOnce: WarnOnce, context: AssembleContext, asynchronous: true): string | Promise<string>
function configText(config: PromptConfig, registries: Registries, warnOnce: WarnOnce, context?: AssembleContext, asynchronous = false) {
  const registry = registries.get(config)!
  if (config.params?.templateEvaluation === true) {
    if (asynchronous) return renderTemplateAsync(config, context, { enabled: config[SESSION_VARIABLES_DISABLED] !== true, warn: warnOnce })
      .then(text => officialChannelText(text, `${config.layer} ${config.id}`, registry, warnOnce))
    try { return officialChannelText(renderTemplate(config, context, { enabled: config[SESSION_VARIABLES_DISABLED] !== true, warn: warnOnce }), `${config.layer} ${config.id}`, registry, warnOnce) }
    catch (error) { warnOnce(`${name}: template ${config.id} failed: ${String(error instanceof Error ? error.message : error)}`); return '' }
  }
  const snapshot = config[SESSION_VARIABLES_DISABLED] !== true && config.texts.some(text => text.includes('{{'))
    ? config.variableStore?.read(config.moduleId!, context) : undefined
  const variables = config[SESSION_VARIABLES_DISABLED] === true ? {} : snapshot?.effective ?? config.variables
  const literalKeys = new Set(Object.keys(snapshot?.session ?? {}))
  const text = config.texts
    .map((item, index) => interpolateVariables(item, variables, context?.agent?.session, {
      ctx: context?.agent?.ctx, keep: registry?.protect, sourceId: `${config.id}#${index}`, literalKeys,
    }))
    .filter((item) => item.length > 0)
    .join('\n\n')
  return officialChannelText(text, `${config.layer} ${config.id}`, registry, warnOnce)
}

const OFFICIAL_NAME_RE = /^[a-z][a-z0-9_]*$/
const NAME_REFERENCE_RE = /\{\{\s*([A-Za-z0-9_.\u4e00-\u9fff-]+)\s*\}\}/g

function shortHash(text: string) {
  let hash = 5381
  for (let index = 0; index < text.length; index += 1) hash = ((hash * 33) ^ text.charCodeAt(index)) >>> 0
  return hash.toString(36)
}

function officialAliasOf(name: string) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  return `sv_${slug.length > 0 ? `${slug}_` : ''}${shortHash(name)}`
}

function registerOfficialVariables(ctx: Context, configs: PromptConfig[], warnOnce: WarnOnce, keep: Keep, shared?: Shared) {
  const registries = new Map<PromptConfig, Registry>(configs.map((config) => [config, { protect: new Set(), alias: new Map(), registered: new Set() }]))
  const systemPrompt = getService<Context['systemPrompt']>(ctx, 'systemPrompt')
  if (systemPrompt === undefined || typeof systemPrompt.variable !== 'function') return registries
  const references = new Map<PromptConfig, Set<string>>()
  const reserved = new Set<string>()
  const facts = new Set<string>()
  for (const config of configs) {
    if (config.params?.templateEvaluation === true || config.variableStore !== undefined) continue
    const referenced = new Set<string>()
    for (const text of config.texts) {
      for (const match of String(text).matchAll(NAME_REFERENCE_RE)) referenced.add(match[1]!)
    }
    references.set(config, referenced)
    for (const name of referenced) {
      if (!Object.hasOwn(config.variables, name) && RUNTIME_FACTS.has(name.toLowerCase())) facts.add(name.toLowerCase())
      if (OFFICIAL_NAME_RE.test(name)) reserved.add(name)
    }
  }
  for (const fact of facts) reserved.add(fact)
  const bindings: Shared['bindings'] = shared?.bindings ?? new Map()
  const usedNames: Set<string> = shared?.usedNames ?? new Set()
  const retained = new Set<string>()
  for (const [config, referenced] of references) {
    const registry = registries.get(config)!
    for (const name of referenced) {
      const declared = Object.hasOwn(config.variables, name) || config.variableStore !== undefined && !isReservedInterpolationName(name)
      const isFact = !declared && RUNTIME_FACTS.has(name.toLowerCase())
      if (!declared && !isFact) continue
      let official = isFact ? name.toLowerCase() : OFFICIAL_NAME_RE.test(name) ? name : officialAliasOf(name)
      try {
        const signature = isFact ? `fact:${official}` : JSON.stringify([config.moduleId, name, config.variableStore === undefined ? Object.entries(config.variables).sort(([a], [b]) => a.localeCompare(b)) : null])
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
            const snapshot = variablesDisabled ? undefined : config.variableStore?.read(config.moduleId!, context)
            const variables = variablesDisabled ? {} : snapshot?.effective ?? config.variables
            const value = Object.hasOwn(variables, source) ? String(variables[source]) : runtimeFactValue(source, session) ?? ''
            const expanded = Object.hasOwn(snapshot?.session ?? {}, source) ? value
              : interpolateVariables(value, variables, session, {
                  ctx, sourceId: `variable:${config.moduleId}:${config.id}:${name}`, literalKeys: new Set(Object.keys(snapshot?.session ?? {})),
                })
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
        warnOnce(`${name}: 官方 prompt 变量 ${official} 注册失败，该引用退回静态解析：${String(error instanceof Error ? error.message : error)}`)
      }
    }
  }
  return registries
}

function rewriteOfficialAliases(text: string, alias: Map<string, string>) {
  if (alias.size === 0) return text
  return text.replace(NAME_REFERENCE_RE, (whole, name) => alias.has(name) ? `{{${alias.get(name)}}}` : whole)
}

export function matchesAgentScope(config: { audience?: unknown; modelScope?: unknown }, agent: Agent | undefined, payload: unknown) {
  if (config.audience != null && agent?.session == null) return false
  if (!matchesAudience(config.audience, isDelegated(agent?.session) ? 'subagent' : 'main')) return false
  return matchesModel(config.modelScope, modelOf(payload, agent))
}

function officialChannelText(text: string, label: string, registry: Pick<Registry, 'alias' | 'registered'>, warnOnce: WarnOnce) {
  const result = stripUnresolvedRefs(rewriteOfficialAliases(text, registry.alias), registry.registered)
  if (result.stripped.length > 0) {
    const samples = [...new Set(result.stripped)].slice(0, 3).join(' ')
    warnOnce(`${name}: ${label} 剥离了 ${result.stripped.length} 处无法解析的引用（${samples}）——请在「模块变量」中登记，或改用本项目宏语法 {{roll::1d6}}`)
  }
  return result.text
}

function sameTextTarget(a: PromptConfig, b: PromptConfig) {
  const field = a.layer === 'system-section' ? 'sectionName' : 'contextName'
  const name = a.params[field]
  return name || b.params[field] ? name === b.params[field] : a.moduleId === b.moduleId
}

function conditionalText(config: PromptConfig) {
  return (config.layer === 'system-section' || config.layer === 'runtime-context')
    && (typeof config.rule?.when === 'function' || typeof config.actionWhen === 'function'
      || (config.rule !== undefined || config.params?.templateEvaluation === true) && config.params?.complete !== true && config.params?.suppressRuntimeContext !== true)
}

const needsResolver = (config: PromptConfig) => config.strategy === 'placeholder' || !KNOWN_STRATEGIES.has(config.strategy)

function textLayerGroups(configs: PromptConfig[]) {
  const sorted = [...configs].sort(compareTextPlacement)
  const groups: PromptConfig[][] = []
  for (const config of sorted) {
    const previous = groups.at(-1)
    const base = previous?.[0]
    // 记忆投递按快照中完整段落的摘要确认。
    if (config.mergeMode === 'merged' && base?.mergeMode === 'merged'
      && config.fill !== 'memory-context' && base.fill !== 'memory-context'
      && sameTextTarget(config, base)
      && conditionalText(config) === conditionalText(base)
      && (config.layer !== 'runtime-context' || conditionalText(config) || !needsResolver(config) && !needsResolver(base))
      && (config.params?.complete === true) === (base.params?.complete === true)
      && (config.params?.suppressRuntimeContext === true) === (base.params?.suppressRuntimeContext === true)
      && config.runtimePoint?.waterfallPosition === base.runtimePoint?.waterfallPosition
      && config.position === base.position && config.order === base.order) previous!.push(config)
    else groups.push([config])
  }
  return groups
}

function registrationGroups(configs: PromptConfig[]) {
  const claimed = new Set<string>()
  return textLayerGroups(configs).map(group => {
    const base = group[0]!
    const field = base.layer === 'system-section' ? 'sectionName' : 'contextName'
    const target = base.params[field]
    if (!target || base.mergeMode !== 'merged') return group
    const key = JSON.stringify([target, base.order])
    if (!claimed.has(key)) {
      claimed.add(key)
      return group
    }
    // 同一具名位置被其他文本隔开时，后段使用首个动作的默认注册名。
    const name = textRegistrationName({ ...base, params: undefined }, field)
    return group.map(config => ({ ...config, params: { ...config.params, [field]: name } }))
  })
}

function dynamicText(config: PromptConfig) {
  return config.audience != null || config.modelScope != null && config.modelScope !== 'all'
    || config.params?.templateEvaluation === true || config.variableStore !== undefined
    || config.texts.some(text => /\{\{\s*(?:random|pick|roll|chance)(?=\s|:|\})/i.test(text)
      || /\{\{\s*(?:CWD|WORKSPACE)(?=\s|:|\})/.test(text))
}

function wireSystemSections(ctx: Context, configs: PromptConfig[], registry: Registries, warnOnce: WarnOnce, keep: Keep, ordered: Order, sourceError?: SourceError) {
  const systemPrompt = getService<Context['systemPrompt']>(ctx, 'systemPrompt')
  if (systemPrompt === undefined || typeof systemPrompt.section !== 'function') {
    if (configs.length > 0) warnOnce(`${name}: systemPrompt service unavailable — system-section configs skipped`)
    return
  }
  for (const group of textLayerGroups(configs)) {
    const base = group[0]!
    try {
      const dynamic = group.some(dynamicText)
      const groupText = dynamic ? '' : group.map((config) => configText(config, registry, warnOnce)).filter((item) => item.length > 0).join('\n\n')
      if (!dynamic && groupText.length === 0) continue
      const text = dynamic
        ? (context: AssembleContext) => group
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
      ordered.sections.push({ name: entryName, config: base })
      if (base.params?.suppressRuntimeContext === true) {
        keep(systemPrompt.suppressRuntimeContext(), `${name}: suppressRuntimeContext ${base.id}`)
      }
    } catch (error) {
      if (sourceError !== undefined) throw sourceError(error, base.moduleId)
      warnOnce(`${name}: system-section config ${base.id} failed: ${String(error instanceof Error ? error.message : error)}`)
    }
  }
}

async function resolvedContextText(ctx: Context, config: PromptConfig, context: AssembleContext, registry: Registry, warnOnce: WarnOnce) {
  const agent = context.agent
  const session = agent?.session
  const resolved = await config.resolve!({ ...context, ctx, agent, session, toolCatalogNames: toolCatalogNames(context), signal: context.signal, decision: { kind: 'ok', messages: [] }, messages: [] })
  if (context.signal?.aborted || resolved == null) return ''
  if (config.fill === 'memory-context') return resolved.text ?? ''
  const snapshot = config[SESSION_VARIABLES_DISABLED] === true ? undefined : config.variableStore?.read(config.moduleId!, context)
  const declared = config[SESSION_VARIABLES_DISABLED] === true ? {} : snapshot?.effective ?? config.variables
  const variables = { ...declared, ...(resolved.variables !== null && typeof resolved.variables === 'object' ? resolved.variables : {}) }
  const literalKeys = new Set(Object.keys(snapshot?.session ?? {}).filter(key => !Object.hasOwn(resolved.variables ?? {}, key)))
  if (config.params?.templateEvaluation === true) {
    const texts = config.texts.length ? config.texts : [resolved.text ?? '']
    return officialChannelText(await renderTemplateAsync({ ...config, texts }, context, { enabled: config[SESSION_VARIABLES_DISABLED] !== true, warn: warnOnce }), `runtime-context ${config.id}`, registry, warnOnce)
  }
  const text = config.texts.length > 0 ? config.texts.join('\n\n') : resolved.text
  const rendered = typeof text === 'string' ? interpolateVariables(text, variables, session, { ctx, sourceId: config.id, literalKeys }) : ''
  return officialChannelText(rendered, `runtime-context ${config.id}`, registry, warnOnce)
}

function contextHolder() {
  const holders = new WeakMap<object, { text: string }>()
  const shared = { text: '' }
  return (context: AssembleContext) => {
    const step = toolStepFor(context)
    if (step === null) return { text: '' }
    const key = step ?? context?.agent
    if (key == null) return shared
    let holder = holders.get(key)
    if (holder === undefined) holders.set(key, holder = { text: '' })
    return holder
  }
}

function wireRuleTextContributions(ctx: Context, configs: PromptConfig[], registry: Registries, warnOnce: WarnOnce, keep: Keep, on: On, ordered: Order, sourceError?: SourceError) {
  if (!configs.length) return []
  const systemPrompt = getService<Context['systemPrompt']>(ctx, 'systemPrompt')
  if (systemPrompt === undefined) { warnOnce(`${name}: systemPrompt unavailable`); return [] }
  const variable = `pt_rule_${newMessageId('text').replace(/[^a-z0-9_]/gi, '_').toLowerCase()}`
  const marker = `{{${variable}}}`
  keep(systemPrompt.variable(variable, () => ''), `${name}: conditional text marker`)
  const bindings: { group: PromptConfig[]; name: string; collection: keyof Order; holderOf?: ReturnType<typeof contextHolder> }[] = []
  for (const layer of ['system-section', 'runtime-context']) for (const group of textLayerGroups(configs.filter(config => config.layer === layer))) {
    const section = layer === 'system-section'
    const base = group[0]!
    const entryName = textRegistrationName(base, section ? 'sectionName' : 'contextName')
    const holderOf = section ? undefined : contextHolder()
    try {
      keep(systemPrompt[section ? 'section' : 'context']({
        name: entryName,
        order: base.order,
        text: section ? (context: AssembleContext) => {
          if (!(sectionPreview in context)) return marker
          return context[sectionPreview] === entryName ? group.flatMap(config => config.texts).join('\n\n') : ''
        } : (context: AssembleContext) => holderOf!(context).text,
        ...base.fill === 'memory-context' ? { interpolate: false } : {},
      }), `${name}: conditional ${entryName}`)
    } catch (error) { throw sourceError === undefined ? error : sourceError(error, base.moduleId) }
    bindings.push({ group, name: entryName, collection: section ? 'sections' : 'contexts', holderOf })
    ordered[section ? 'sections' : 'contexts'].push({ name: entryName, config: base })
  }
  let active = true
  keep(() => { active = false }, `${name}: conditional text lifecycle`)
  const capture = (replacements?: Replacements): Events['system-prompt/assemble'] => Object.assign(async (assembly: PromptPresentation, context: AssembleContext, next: () => Promise<PromptPresentation>, invocation?: RuleFrame) => {
    const frame = invocation ?? ruleFrame('system-prompt/assemble', [assembly, context], warnOnce)
    for (const binding of bindings) {
      const entry = binding.collection === 'sections'
        ? assembly.sections.find(item => item.name === binding.name && item.text === marker)
        : assembly.contexts.find(item => item.name === binding.name)
      if (entry === undefined) continue
      const holder = binding.holderOf === undefined ? undefined : binding.holderOf(context)
      entry.text = ''
      if (holder !== undefined) holder.text = ''
      const blocks: {text: string}[] = []
      const publish = (final = assembly) => {
        if (!active || context.signal?.aborted) return
        const target = final[binding.collection].find(item => item.name === binding.name)
        if (target === undefined) return
        target.text = blocks.map(block => block.text).filter(Boolean).join('\n\n')
        if (holder !== undefined) holder.text = target.text
      }
      for (const original of binding.group) {
        const config = replacements?.get(original.runtimeRegistration!) ?? original
        if (!active || context.signal?.aborted || !actionMatches(config, frame) || !matchesAgentScope(config, context.agent, frame.subject)) continue
        const block = { text: '' }
        blocks.push(block)
        const render = async (final?: PromptPresentation) => {
          try {
            const reminder = actionMemoryReminder(config, frame)
            const text = config.layer === 'runtime-context' && needsResolver(config)
              ? await resolvedContextText(ctx, config, context, registry.get(original)!, warnOnce)
              : await configText(original, registry, warnOnce, context, true)
            if (!recheckMemoryReminder(config, frame, reminder)) return
            if (text.length) {
              const stamp = reminder === undefined ? '' : `\n<!-- memory-reminder:${Buffer.from(JSON.stringify({ moduleId: config.moduleId, pendingVersion: reminder.pendingVersion, epoch: reminder.epoch })).toString('base64')} -->`
              block.text = text + stamp
            }
          } catch (error) { warnOnce(`${name}: rule text ${config.id} failed: ${String(error instanceof Error ? error.message : error)}`) }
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

function wireRuntimeContexts(ctx: Context, configs: PromptConfig[], registry: Registries, warnOnce: WarnOnce, keep: Keep, on: On, ordered: Order, sourceError?: SourceError) {
  const disposers: Release[] = []
  const systemPrompt = getService<Context['systemPrompt']>(ctx, 'systemPrompt')
  if (systemPrompt === undefined || typeof systemPrompt.context !== 'function') {
    if (configs.length > 0) warnOnce(`${name}: systemPrompt service unavailable — runtime-context configs skipped`)
    return disposers
  }
  const staticConfigs = configs.filter((config) => !needsResolver(config))
  for (const group of textLayerGroups(staticConfigs)) {
    const base = group[0]!
    try {
      const dynamic = group.some(dynamicText)
      const render = (context?: AssembleContext) => group.filter(config => matchesAgentScope(config, context?.agent, context))
        .map(config => configText(config, registry, warnOnce, context)).filter(item => item.length > 0).join('\n\n')
      const text = dynamic ? render : render()
      if (typeof text === 'string' && text.length === 0) continue
      const entryName = textRegistrationName(base, 'contextName')
      keep(systemPrompt.context({
        name: entryName,
        order: base.order,
        text,
      }), `${name}: context ${base.id}`)
      ordered.contexts.push({ name: entryName, config: base })
    } catch (error) {
      if (sourceError !== undefined) throw sourceError(error, base.moduleId)
      if (base.linkedDelivery) throw error
      warnOnce(`${name}: runtime-context config ${base.id} failed: ${String(error instanceof Error ? error.message : error)}`)
    }
  }
  const placeholders = configs.filter(needsResolver)
    .sort(compareTextPlacement)
  if (placeholders.length === 0) return disposers
  const registered = new Map<string, { config: PromptConfig; holderOf: ReturnType<typeof contextHolder> }>()
  let active = true
  keep(() => { active = false }, `${name}: runtime-context lifecycle`)
  for (const config of placeholders) {
    try {
      const contextName = textRegistrationName(config, 'contextName')
      const holderOf = contextHolder()
      keep(systemPrompt.context({
        name: contextName,
        order: config.order,
        text: (context: AssembleContext) => holderOf!(context).text,
        ...config.fill === 'memory-context' ? { interpolate: false } : {},
      }), `${name}: context ${config.id}`)
      registered.set(contextName, { config, holderOf })
      ordered.contexts.push({ name: contextName, config })
    } catch (error) {
      if (sourceError !== undefined) throw sourceError(error, config.moduleId)
      warnOnce(`${name}: runtime-context placeholder ${config.id} failed: ${String(error instanceof Error ? error.message : error)}`)
    }
  }
  disposers.push(on('system-prompt/assemble', async (assembly, context, next) => {
    const entries = assembly.contexts.filter(entry => registered.has(entry.name))
    for (const entry of entries) {
      const { config, holderOf } = registered.get(entry.name)!
      const holder = holderOf(context)
      entry.text = ''
      holder.text = ''
      if (!active || context.signal?.aborted || !matchesAgentScope(config, context.agent, context)) continue
      const render = async (final = assembly) => { try {
        const text = await resolvedContextText(ctx, config, context, registry.get(config)!, warnOnce)
        const target = final.contexts.find(item => item.name === entry.name)
        if (active && !context.signal?.aborted && target !== undefined) { target.text = text; holder.text = text }
      } catch (error) {
        warnOnce(`${name}: runtime-context ${config.id} resolve failed: ${String(error instanceof Error ? error.message : error)}`)
      } }
      if (config.fill === 'tool-catalog' && deferToolCatalog(context, render)) continue
      await render()
    }
    if (!active || context.signal?.aborted) for (const entry of entries) entry.text = ''
    return next()
  }))
  return disposers
}

export function pluginMessage(prefix: string, text: string, summary: string, source: NoticeSource = {}): UserMessage {
  return {
    id: newMessageId(prefix) as UserMessage['id'],
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: PROMPT_SOURCE, ...source, ...notice(summary) } as PluginNotice,
  }
}

function layerText(config: PromptConfig, agent: Agent, warnOnce: WarnOnce) {
  try {
    if (config.params?.templateEvaluation === true) return renderTemplate(config, { agent }, { enabled: config[SESSION_VARIABLES_DISABLED] !== true, warn: warnOnce })
    const snapshot = config[SESSION_VARIABLES_DISABLED] === true ? undefined : config.variableStore?.read(config.moduleId!, { agent })
    const variables = config[SESSION_VARIABLES_DISABLED] === true ? {} : snapshot?.effective ?? config.variables
    const literalKeys = new Set(Object.keys(snapshot?.session ?? {}))
    return config.texts
      .map((item, index) => interpolateVariables(item, variables, agent?.session, {
        ctx: agent?.ctx, sourceId: `${config.moduleId}:${config.id}#${index}`, literalKeys,
      }))
      .filter((item) => item.length > 0)
      .join('\n\n')
  } catch (error) {
    warnOnce(`${name}: ${config.layer} ${config.id} text failed: ${String(error instanceof Error ? error.message : error)}`)
    return ''
  }
}

export const TURN_STOP_MAX_PER_TURN = 1
export const TURN_STOP_MAX_PER_SESSION = 3

export const TURN_STOP_MAX_TRACKED_TURNS = 8

export function createTurnStopBudget() {
  const state = sessionState<Turn>(undefined, () => ({ turns: new Map(), total: 0 }))

  const stateOf = (sessionId: string, turn: number): Turn => {
    const entry: Turn = state.get({ id: sessionId }) ?? { turns: new Map(), total: 0 }
    if (!Number.isFinite(turn)) return entry
    if (!entry.turns.has(turn) && entry.turns.size >= TURN_STOP_MAX_TRACKED_TURNS) {
      const oldest = [...entry.turns.keys()].sort((a, b) => a - b)
      for (const key of oldest.slice(0, entry.turns.size - TURN_STOP_MAX_TRACKED_TURNS + 1)) entry.turns.delete(key)
    }
    if (!entry.turns.has(turn)) entry.turns.set(turn, 0)
    return entry
  }

  return {
    entry: stateOf,
    available: (entry: Turn, turn: number) => {
      const turnCount = Number.isFinite(turn) ? (entry.turns.get(turn) ?? 0) : 0
      return turnCount < TURN_STOP_MAX_PER_TURN && entry.total < TURN_STOP_MAX_PER_SESSION
    },
    claim: (entry: Turn, turn: number) => {
      if (Number.isFinite(turn)) entry.turns.set(turn, (entry.turns.get(turn) ?? 0) + 1)
      entry.total += 1
    },
  }
}

function wireTurnStops(configs: PromptConfig[], warnOnce: WarnOnce, on: On, turnStopBudgets?: Budgets) {
  const disposers: Release[] = []
  if (configs.length === 0) return disposers
  const budgets: Budgets = turnStopBudgets ?? new Map()

  for (const config of configs) {
    const source = config.moduleId ?? ''
    if (!budgets.has(source)) budgets.set(source, createTurnStopBudget())
    const budget = budgets.get(source)!
    disposers.push(on('agent/turn-stopping', (payload, _next, invocation) => {
      const { agent, turn } = payload
      try {
        if (payload.signal?.aborted) return
        if (!actionMatches(config, invocation ?? ruleFrame('agent/turn-stopping', [payload], warnOnce))) return
        const session: Pick<Agent['session'], 'id' | 'inheritedEventCount'> | undefined = agent?.session
        if (session?.id === undefined || typeof agent.steer !== 'function') return
        if (!matchesAgentScope(config, agent, payload)) return
        if (config.dedupe === 'session' && injectedMessage(config, session)) return
        const entry = budget.entry(session.id, turn)
        if (!budget.available(entry, turn)) return
        const text = layerText(config, agent, warnOnce)
        if (text.length === 0) return
        budget.claim(entry, turn)
        agent.steer(pluginMessage(`turn-stop-${config.id}`, text, ruleSummary(config), identityStampOf(config)))
      } catch (error) {
        warnOnce(`${name}: turn-stop config ${config.id} failed: ${String(error instanceof Error ? error.message : error)}`)
      }
    }))
  }
  return disposers
}

function mainSessionForChild(ctx: Context, id: SessionId) {
  const agents = getService<Context['agents']>(ctx, 'agents')
  const sessions = getService<Context['sessions']>(ctx, 'sessions')
  const visited = new Set<string>()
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

function wireSubagentEvents(ctx: LayerContext, configs: PromptConfig[], warnOnce: WarnOnce, on: On, keep: Keep, owner?: Agent) {
  const startConfigs = configs.filter((config) => config.layer === 'subagent-start')
  const endConfigs = configs.filter((config) => config.layer === 'subagent-end')
  const trackExternal = endConfigs.some(config => config.params?.action === 'inject-main-external')
  type LocalRun = { id: SessionId; mainId?: SessionId; agent?: Agent; session: Agent['session']; model?: string }
  type ExternalRun = { id: SessionId; provider: string; parent: Agent; main: Agent }
  const runs = new Map<string, LocalRun | ExternalRun>()
  if (endConfigs.length > 0) {
    const stop = ctx.on('subagent/start', function (this: unknown, info) {
      if (typeof info?.runId !== 'string' || !info.runId || typeof info.id !== 'string' || !info.id || runs.has(info.runId)) return
      const agents = getService<Context['agents']>(ctx, 'agents')
      let run: LocalRun | ExternalRun
      if (info.local === false) {
        if (!trackExternal || !info.provider || !info.parentSessionId || agents?.get(info.id)) return
        const parent = agents?.get(info.parentSessionId)
        if (!parent?.ctx.fiber.isLive) return
        const main = ctx.get('subagents')?.rootOf(parent)
        if (!main?.ctx.fiber.isLive || main !== carrierKeyOf(this) || (owner && main !== owner)) return
        run = { id: info.id, provider: info.provider, parent, main }
      } else {
        const child = agents?.get?.(info.id)
        const session = child?.session ?? getService<Context['sessions']>(ctx, 'sessions')?.get?.(info.id)
        if (session === undefined) return
        run = { id: info.id, mainId: mainSessionForChild(ctx, info.id), agent: child, session, model: modelOf(info, child) }
      }
      if (runs.size >= MAX_TRACKED_SESSIONS) runs.delete(runs.keys().next().value!)
      runs.set(info.runId, run)
    })
    keep(() => { stop(); runs.clear() }, `${name}: track subagent runs`)
  }
  if (startConfigs.length > 0) {
    on('subagent/start', (info, _next, invocation) => {
      try {
        if (info?.local === false) return
        const child = getService<Context['agents']>(ctx, 'agents')?.get?.(info?.id)
        if (child === undefined) return
        const frame = invocation ?? ruleFrame('subagent/start', [info], warnOnce, ctx)
        frame.subject.agent = child
        for (const config of startConfigs) {
          if (!actionMatches(config, frame)) continue
          if (!matchesAgentScope(config, child, frame.subject)) continue
          if (typeof child.inject !== 'function') continue
          const text = layerText(config, child, warnOnce)
          if (text.length === 0) continue
          child.inject(pluginMessage(`subagent-start-${config.id}`, text, ruleSummary(config), identityStampOf(config)))
        }
      } catch (error) {
        warnOnce(`${name}: subagent-start failed: ${String(error instanceof Error ? error.message : error)}`)
      }
    })
  }
  if (endConfigs.length > 0) {
    const capture = (replacements?: Replacements): Events['subagent/end'] => Object.assign(function (
      this: unknown, info: ChildEvent, _next?: unknown, invocation?: RuleFrame,
    ) {
      try {
        const agents = getService<Context['agents']>(ctx, 'agents')
        const recorded = runs.get(info?.runId)
        const external = info?.local === false
        if (recorded && (recorded.id !== info.id || ('parent' in recorded) !== external)) return
        const frame = invocation ?? ruleFrame('subagent/end', [info], warnOnce, ctx)
        let externalMain: Agent | undefined
        let localMainId: SessionId | undefined
        if (recorded && 'parent' in recorded) {
          const { parent, main, provider } = recorded
          if (info.provider !== provider || info.parentSessionId !== parent.id || agents?.get(info.id)
            || carrierKeyOf(this) !== main || !parent.ctx.fiber.isLive || !main.ctx.fiber.isLive
            || ctx.get('subagents')?.rootOf(parent) !== main) return
          externalMain = main
        } else if (!external) {
          localMainId = recorded?.mainId
          const child = agents?.get?.(info?.id)
          frame.subject.agent = child ?? recorded?.agent
          frame.subject.session = child?.session ?? recorded?.session ?? getService<Context['sessions']>(ctx, 'sessions')?.get?.(info?.id)
          if (child === undefined) frame.subject.model = modelOf(info, { options: { model: recorded?.model } })
        }
        runs.delete(info?.runId)
        for (const original of endConfigs) {
          const config = replacements?.get(original.runtimeRegistration ?? original) ?? original
          if (!actionMatches(config, frame)) continue
          if (!matchesModel(config.modelScope, modelOf(frame.subject))) continue
          const action = config.params?.action
          if (action !== 'inject-main' && action !== 'inject-main-external') {
            ctx.logger?.info?.(`${name}: subagent-end ${config.id} matched (observe only)`)
            continue
          }
          if (typeof info?.runId !== 'string' || info.runId.length === 0) continue
          let main = externalMain
          if (action === 'inject-main') {
            if (external) continue
            const mainId = localMainId ?? mainSessionForChild(ctx, info.id)
            main = mainId === undefined ? undefined : agents?.get?.(mainId)
          } else if (!main) continue
          if (main?.session === undefined || typeof main.inject !== 'function') {
            warnOnce(`${name}: subagent-end ${config.id} has no live main session`)
            continue
          }
          const text = layerText(config, main, warnOnce)
          if (text.length === 0) continue
          let delivered = subagentEndDeliveries.get(main.session)
          if (delivered === undefined) { delivered = new Map(); subagentEndDeliveries.set(main.session, delivered) }
          const key = JSON.stringify([info.runId, config.moduleId, config.id])
          if (delivered.has(key)) continue
          if (delivered.size >= MAX_TRACKED_SESSIONS) delivered.delete(delivered.keys().next().value!)
          delivered.set(key, true)
          main.inject(pluginMessage(`subagent-end-${config.id}`, text, ruleSummary(config), identityStampOf(config)))
        }
      } catch (error) {
        warnOnce(`${name}: subagent-end failed: ${String(error instanceof Error ? error.message : error)}`)
      }
    }, { capture })
    on('subagent/end', capture())
  }
}

function orderedNamesOf(entries: OrderEntry[]) {
  return [...new Set([...entries]
    .sort((left, right) => compareTextPlacement(left.config, right.config))
    .map((entry) => entry.name))]
}

function orderedRanks(entries: OrderEntry[]) {
  return new Map(orderedNamesOf(entries).map((name, index) => [name, index]))
}

function registerDeliveryOrder(ctx: Context, keep: Keep, ranks: () => ReadonlyMap<string, number>) {
  keep(ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
    const rank = ranks()
    const result = await next()
    if (rank.size < 2) return result
    const list = result?.contexts
    if (!Array.isArray(list)) return result
    const slots: number[] = []
    for (let index = 0; index < list.length; index++) {
      if (rank.has(list[index]!.name)) slots.push(index)
    }
    if (slots.length < 2) return result
    const ordered = slots.map((index) => list[index]!).sort((left, right) => rank.get(left.name)! - rank.get(right.name)!)
    if (slots.every((slot, index) => list[slot] === ordered[index])) return result
    const nextList = [...list]
    slots.forEach((slot, index) => { nextList[slot] = ordered[index]! })
    return { ...result, contexts: nextList }
  }, { prepend: true }), `${name}: contexts order`)
}

function splitText(configs: PromptConfig[]) {
  const conditional: PromptConfig[] = []
  const regular: PromptConfig[] = []
  for (const config of configs) {
    if (conditionalText(config)) conditional.push(config)
    else regular.push(config)
  }
  return { conditional, regular }
}

export function wireLayers(ctx: Context, configs: PromptConfig[], warnOnce: WarnOnce, options: Options = {}) {
  configs = configs.filter(config => {
    if (config.layer !== 'system-section' || config.audience == null
      || config.params?.complete !== true && config.params?.suppressRuntimeContext !== true) return true
    if (options.agent?.session === undefined) throw new TypeError(`${name}: fixed system-section ${config.id} with audience requires an explicit Agent in options.agent`)
    return matchesAudience(config.audience, isDelegated(options.agent.session) ? 'subagent' : 'main')
  })
  configs = [...configs].sort(compareConfigSequence)
  for (const config of configs) {
    if (!INJECTION_LAYERS.some(layer => layer === config.layer)) warnOnce(`${name}: ${config.id}: layer ${String(config.layer)} 没有注入通道，已跳过（工具链的裁决请用 decision / append-context）`)
  }
  const owned: Release[] = []
  const keep: Keep = (dispose, label) => {
    if (typeof dispose !== 'function') return () => {}
    let active = true
    const release = () => { if (active) { active = false; dispose() } }
    owned.push(release); keepDisposer(ctx, release, label)
    return release
  }
  const host = ctx as LayerContext
  const on: On = (channel, handler) => keep(options.on ? options.on(channel, handler) : host.on(channel, handler), `${name}: ${channel}`)
  const dispose = () => {
    for (const release of owned.splice(0).reverse()) { try { release() } catch {} }
  }
  try {
    const ordered = options.ordered ?? { sections: [], contexts: [] }
    const registry = registerOfficialVariables(ctx, configs.filter((config) => config.layer === 'system-section' || config.layer === 'runtime-context'), warnOnce, keep, options.sharedVariables)
    const { conditional, regular } = splitText(configs)
    wireSystemSections(ctx, regular.filter((config) => config.layer === 'system-section'), registry, warnOnce, keep, ordered, options.sourceError)
    wireRuntimeContexts(ctx, regular.filter((config) => config.layer === 'runtime-context'), registry, warnOnce, keep, on, ordered, options.sourceError)
    wireRuleTextContributions(ctx, conditional, registry, warnOnce, keep, on, ordered, options.sourceError)
    wireTurnStops(configs.filter((config) => config.layer === 'turn-stop'), warnOnce, on, options.turnStopBudgets)
    wireSubagentEvents(host, configs.filter((config) => config.layer === 'subagent-start' || config.layer === 'subagent-end'), warnOnce, on, keep, options.agent)
    if (options.deliveryOrder !== false) {
      const names = orderedNamesOf(ordered.sections)
      if (names.length > 1) {
        const sections = createSectionPresentation(ctx, () => names)
        sections.bind()
        keep(() => sections.dispose(), `${name}: sections order`)
      }
      const ranks = orderedRanks(ordered.contexts)
      if (ranks.size > 1) registerDeliveryOrder(ctx, keep, () => ranks)
    }
    return dispose
  } catch (error) {
    dispose()
    throw error
  }
}

export function createLayerRuntime(ctx: Context, warnOnce: WarnOnce, options: Options = {}) {
  let records: ReturnType<typeof mount>[] = []
  let sectionNames: string[] = []
  let contextRanks = new Map<string, number>()
  let active = true
  const listeners: Release[] = []
  const sharedVariables: Shared = { bindings: new Map(), usedNames: new Set() }
  const keep: Keep = release => { listeners.push(release); return release }
  try {
    registerDeliveryOrder(ctx, keep, () => contextRanks)
  } catch (error) {
    for (const release of listeners.reverse()) release()
    throw error
  }
  const groupsOf = (configs: PromptConfig[]) => {
    const groups: PromptConfig[][] = []
    for (const layer of ['system-section', 'runtime-context']) {
      groups.push(...registrationGroups(configs.filter(config => config.layer === layer)))
    }
    const other = configs.filter(config => !['system-section', 'runtime-context'].includes(config.layer))
    return [...groups, ...other.map(config => [config])]
  }
  const mount = (configs: PromptConfig[]) => {
    const ordered: Order = { sections: [], contexts: [] }
    const handlers: { channel: keyof Events; handler: Capturable<Events[keyof Events]>; config: PromptConfig }[] = []
    const dispose = wireLayers(ctx, configs, warnOnce, {
      ...options, sharedVariables, ordered, deliveryOrder: false,
      on(channel, handler) { handlers.push({ channel, handler, config: configs[0]! }); return () => {} },
    })
    return { configs, ordered, handlers, dispose }
  }
  const registration = (config: PromptConfig) => config.runtimeRegistration ?? config
  return {
    replace(configs: PromptConfig[]) {
      if (!active) throw new Error('rule text runtime disposed')
      const groups = groupsOf(configs)
      const byFirst = new Map(records.map(record => [registration(record.configs[0]!), record]))
      const retained = groups.map(group => {
        const record = byFirst.get(registration(group[0]!))
        return record?.configs.length === group.length && sameTextTarget(record.configs[0]!, group[0]!) && group.every((config, index) =>
          registration(record.configs[index]!) === registration(config) && record.configs[index]!.moduleId === config.moduleId) ? record : undefined
      })
      const retainedSet = new Set(retained)
      const removed = records.filter(record => !retainedSet.has(record))
      for (const record of removed) record.dispose()
      const created: ReturnType<typeof mount>[] = []
      try {
        records = groups.map((group, index) => {
          const prior = retained[index]
          if (prior) {
            if (group.every((config, i) => config === prior.configs[i])) return prior
            const replacements = new Map(group.map(config => [registration(config), config]))
            const handlers = prior.handlers.map(({ channel, handler }) => ({
              channel, config: group[0]!, handler: handler.capture?.(replacements) ?? handler,
            }))
            return { ...prior, configs: group, handlers }
          }
          const record = mount(group)
          created.push(record)
          return record
        })
        sectionNames = orderedNamesOf(records.flatMap(record => record.ordered.sections))
        contextRanks = orderedRanks(records.flatMap(record => record.ordered.contexts))
      } catch (error) {
        for (const record of created.reverse()) record.dispose()
        const old = records
        records = old.filter(record => !removed.includes(record))
        for (const record of removed) records.push(mount(record.configs))
        throw error
      }
    },
    commit(configs: PromptConfig[]) {
      if (!options.turnStopBudgets?.size) return
      const owners = new Set(configs.map(config => config.moduleId ?? ''))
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
