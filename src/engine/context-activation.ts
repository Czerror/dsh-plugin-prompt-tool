import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ActivationSettings, PromptConfig, PromptParams, PromptMessage } from './compile/prompt-config.ts'
import type { TemplateSnapshot } from './template-evaluation.ts'
import type { ContextActivationDiagnosticsSnapshot } from './compile/diagnostics.ts'
export type { ContextActivationDiagnosticsSnapshot, PreStepDiagnostics } from './compile/diagnostics.ts'

type Entry = PromptConfig & {params: PromptParams & {activation: ActivationSettings}}
interface Material {
  text: string
  depth: number
  keys: string[]
  secondaryKeys: string[]
  match?: ReturnType<ReturnType<typeof createAnchorMatcher>['scan']>
}
interface EntryState { generation: string; roll: number; groupRoll?: number; last?: number }
type Selection = Set<PromptConfig> & {
  commit?(config: PromptConfig): void
  reserve?(config: PromptConfig, text: string): boolean
}
type Variables = TemplateSnapshot & Required<Pick<TemplateSnapshot,'module'|'global'>>
import { createAnchorMatcher } from './anchor-match.ts'
import { currentEvents } from './history.ts'
import { conversationText, frameHistory } from '../internal/history-view.ts'
import { interpolateVariables, stripUnresolvedRefs } from './interpolate.ts'
import { evaluateTemplate } from './template-evaluation.ts'
import { isConversationMessage } from './condition-facts.ts'
import { isSuccessfulCompactionEnd } from './compaction-epoch.ts'

export function conversationMessages(session: unknown, pending: readonly PromptMessage[] = []) {
  return collectMessages(currentEvents(session), pending).map(describeMessage)
}

interface ConversationEntry { message: PromptMessage; role: string; text?: string }

function textOf(entry: ConversationEntry) {
  return entry.text ??= conversationText(entry.message.content)
}

function describeMessage(entry: ConversationEntry): { id: unknown; role: string; text: string } {
  return { id: entry.message.id, role: entry.role, text: textOf(entry) }
}

function collectMessages(events: ReturnType<typeof currentEvents>, pending: readonly PromptMessage[]) {
  const result: ConversationEntry[] = [], ids = new Set<string>()
  const add = (message: PromptMessage, role: string) => {
    if (!message || !['user', 'assistant'].includes(role) || !isConversationMessage(message, role)) return
    if (message.id && ids.has(message.id)) return
    if (message.id) ids.add(message.id)
    result.push({ message, role })
  }
  const seenSeq = new Set<number>()
  for (const event of events) {
    if (event?.seq !== undefined) {
      if (seenSeq.has(event.seq)) continue
      seenSeq.add(event.seq)
    }
    if (event?.type === 'user/message' || event?.type === 'assistant/message') add(event.data?.message ?? event.data, event.type.split('/')[0]!)
  }
  for (const message of pending) add(message, message.role ?? 'user')
  return result
}

const sessions = new WeakMap<object, WeakMap<PromptConfig, EntryState>>()
const boundaries = new WeakMap<object, number>()
const matchers = new WeakMap<PromptParams, {signature: string; matcher: ReturnType<typeof createAnchorMatcher>}>()
const lastRuns = new WeakMap<object, ContextActivationDiagnosticsSnapshot>()

export const DIAGNOSTIC_LIMIT = 200

export function clearContextActivationDiagnostics(session: unknown) {
  if (session && typeof session === 'object') lastRuns.delete(session)
}

export function lastContextActivationDiagnostics(session: unknown): ContextActivationDiagnosticsSnapshot {
  return (session && typeof session === 'object' ? lastRuns.get(session) : undefined) ?? { records: [], truncated: false, step: 0, evaluated: false }
}

interface ActivationOptions {
  subject?: object
  preview?: (config: PromptConfig) => string
  estimateTokens?: (text: string) => number | undefined
}

export function selectContextActivation(configs: readonly PromptConfig[], session: Agent['session'], messages: readonly PromptMessage[], warn: (message: string) => void = () => {}, readVariables: (config: PromptConfig) => Variables = () => ({ module: {}, global: {} }), options: ActivationOptions = {}) {
  const entries = configs.filter((config): config is Entry => config.enabled !== false && config.strategy === 'context-activation')
  const snapshot: ContextActivationDiagnosticsSnapshot = { records: [], truncated: false, step: 0, evaluated: true }
  const note = (config: PromptConfig, stage: string, reason: string, extra?: Record<string, unknown>) => {
    if (snapshot.records.length >= DIAGNOSTIC_LIMIT) { snapshot.truncated = true; return }
    snapshot.records.push({ id: String(config.id ?? ''), stage, reason, ...extra })
  }
  const finish = (selection: Selection) => {
    lastRuns.set(session, snapshot)
    return Object.assign(selection, { diagnostics: snapshot })
  }
  for (const config of configs) {
    if (config.enabled === false && config.strategy === 'context-activation') note(config, 'excluded', 'disabled')
  }
  if (!entries.length) return finish(new Set())
  const history = frameHistory(session, options.subject)
  const chat = collectMessages(history.visible, messages)
  const batch = collectMessages([], messages)
  snapshot.step = chat.length
  const boundary = history.events.findLastIndex(isSuccessfulCompactionEnd)
  let state = sessions.get(session)
  if (!state || boundaries.get(session) !== boundary) {
    state = new WeakMap()
    sessions.set(session, state)
    boundaries.set(session, boundary)
  }
  const latest = chat.at(-1)
  const generation = JSON.stringify([chat.length, latest && describeMessage(latest)])
  const selected: Selection = new Set(), failed = new Set<Entry>(), occupied = new Set<string>()
  const stickyEntries = new Set<Entry>(), candidates: Entry[] = []
  const updates = new Map<PromptConfig, EntryState>()
  selected.commit = config => {
    if (!selected.has(config)) return
    note(config, 'committed', 'injected')
    const update = updates.get(config)
    if (update) state.set(config, update)
  }
  const priority = [...entries].sort((a, b) => b.order - a.order)
  const recursiveText: string[] = []
  const used = new Map<string, number>()
  const costs = new Map<PromptConfig, number>()
  selected.reserve = (config, text) => {
    const { tokenBudget, budgetGroup, ignoreBudget } = config.params?.activation ?? {}
    if (tokenBudget === undefined) return true
    const key = JSON.stringify([config.moduleId, budgetGroup])
    const cost = options.estimateTokens?.(text)
    const total = (used.get(key) ?? 0) - (costs.get(config) ?? 0) + (cost ?? 0)
    if (!ignoreBudget && (cost === undefined || total >= tokenBudget)) {
      note(config, 'rejected', cost === undefined ? 'budget-unavailable' : 'budget', { tokenBudget })
      return false
    }
    used.set(key, total)
    costs.set(config, cost ?? 0)
    return true
  }
  const variablesByConfig = new Map<Entry, Variables>()
  const variablesOf = (config: Entry) => {
    let variables = variablesByConfig.get(config)
    if (!variables) { variables = readVariables(config); variablesByConfig.set(config, variables) }
    return variables
  }
  const preview = (config: Entry) => {
    const text = config.texts.join('\n\n')
    if (!text.includes('{{')) return text
    if (config.params.templateEvaluation === true && options.preview) return options.preview(config)
    const variables = variablesOf(config)
    if (config.params.templateEvaluation === true) {
      const result = evaluateTemplate(text, { ...variables, session, sourceId: (config.moduleId ?? '') + ':' + config.id })
      return stripUnresolvedRefs(result.text).text
    }
    return interpolateVariables(text, { ...variables.global, ...variables.module, ...variables.sessionVariables }, session, {
      ctx: variables.ctx, sourceId: config.id, literalKeys: new Set(Object.keys(variables.sessionVariables ?? {})),
    })
  }
  const delayLevels = [...new Set(entries
    .map(config => config.params.activation.delayUntilRecursion)
    .filter((value): value is number | true => Boolean(value))
    .map(value => value === true ? 1 : value))].sort((a, b) => a - b)
  let delayLevel = delayLevels.shift() ?? 0
  const matcherOf = (config: Entry, material: Material) => {
    const p = config.params
    const signature = JSON.stringify([material.keys, material.secondaryKeys, p.caseSensitive, p.wholeWords, p.useRegex, p.wordBoundary])
    let compiled = matchers.get(p)
    if (compiled?.signature !== signature) {
      compiled = { signature, matcher: createAnchorMatcher({ keys: material.keys, secondaryKeys: material.secondaryKeys, caseSensitive: p.caseSensitive === true, wholeWords: p.wholeWords === true, useRegex: p.useRegex, wordBoundary: p.wordBoundary }) }
      matchers.set(p, compiled)
    }
    return compiled.matcher
  }
  const maxPasses = entries.length + delayLevels.length
  for (let pass = 0; pass <= maxPasses; pass++) {
    candidates.length = 0
    const scanCache = new Map<Entry, Material>()
    const scanOf = (config: Entry, activation: ActivationSettings) => {
      let material = scanCache.get(config)
      if (material !== undefined) return material
      const history = activation.scan === 'history'
      const depth = activation.scanDepth ?? (history ? 2 : batch.length)
      const parts = depth === 0 ? [] : (history ? chat : batch).slice(-depth).reverse().map(textOf)
      const render = (text: string, source: string) => !text.includes('{{') ? text : evaluateTemplate(text, { ...variablesOf(config), session, sourceId: `${config.moduleId ?? ''}:${config.id}:${source}`, readOnly: true }).text
      for (const key of activation.scanVariables ?? []) {
        const variables = variablesOf(config)
        const literal = Object.hasOwn(variables.sessionVariables ?? {}, key)
          const value = literal ? variables.sessionVariables![key] : Object.hasOwn(variables.module, key) || variables.moduleRefs?.has(key)
            ? variables.module[key] : Object.hasOwn(variables.global, key) ? variables.global[key] : undefined
        if (depth > 0 && typeof value === 'string') parts.push(literal ? value : render(value, `scan:${key}`))
      }
      if (pass > 0 && depth > 0 && config.contextActivationRecursive === true) parts.push(...recursiveText)
      const p = config.params
      const keys = (p.keys ?? []).map((key, index) => render(key, `keys:${index}`)).filter(Boolean)
      const secondaryKeys = (p.secondaryKeys ?? []).map((key, index) => render(key, `secondaryKeys:${index}`))
      material = { depth, keys, secondaryKeys, text: parts.length ? '\x01' + parts.join('\n\x01') : '' }
      scanCache.set(config, material)
      return material
    }
    const matchOf = (config: Entry, material: Material) => material.match ??= matcherOf(config, material).scan(material.text)
    const scoreOf = (config: Entry, activation: ActivationSettings) => {
      const material = scanOf(config, activation)
      const match = matchOf(config, material)
      if (material.keys.length === 0) return 0
      if (material.secondaryKeys.length === 0) return match.primary
      const logic = config.params.selectiveLogic ?? 'AND_ANY'
      if (logic === 'AND_ANY') return match.primary + match.secondary
      if (logic === 'AND_ALL') return match.secondary === material.secondaryKeys.length ? match.primary + match.secondary : match.primary
      return match.primary
    }
    for (const config of priority) {
      if (selected.has(config) || failed.has(config)) continue
      const p = config.params, activation = p.activation
      const previous = state.get(config)
      const { sticky: duration = 0, delay = 0, cooldown = 0 } = activation
      const sticky = previous?.last !== undefined && duration > 0 && chat.length < previous.last + duration
      if (sticky) { stickyEntries.add(config); note(config, 'candidate', 'sticky') }
      if (chat.length < delay) { note(config, 'excluded', 'delay', { delay, messages: chat.length }); continue }
      if (!sticky && previous?.last !== undefined && cooldown > 0 && chat.length > previous.last
        && chat.length < previous.last + duration + cooldown) { note(config, 'excluded', 'cooldown'); continue }
      const delayUntil = activation.delayUntilRecursion
      if (!sticky && delayUntil && (pass === 0 || Number(delayUntil) > delayLevel)) {
        note(config, 'excluded', 'delay-until-recursion', { delayUntilRecursion: delayUntil, level: delayLevel, pass })
        continue
      }
      if (pass > 0 && activation.excludeRecursion === true) { note(config, 'excluded', 'recursion'); continue }
      if (pass > 0 && config.contextActivationRecursive !== true && !delayUntil) { note(config, 'excluded', 'recursion'); continue }
      let active = sticky || p.constant === true
      const reason = sticky ? 'sticky' : p.constant === true ? 'constant' : 'key-match'
      if (!active) {
        try {
          const material = scanOf(config, activation)
          const match = matchOf(config, material)
          active = match.primary > 0
          const logic = p.selectiveLogic ?? 'AND_ANY'
          const detail = { scanDepth: material.depth, primary: match.primary, secondary: match.secondary, secondaryKeys: material.secondaryKeys.length, logic }
          if (active && activation.selective === true && material.secondaryKeys.length > 0) {
            active = logic === 'NOT_ALL' ? match.secondary < material.secondaryKeys.length : logic === 'NOT_ANY' ? match.secondary === 0
              : logic === 'AND_ALL' ? match.secondary === material.secondaryKeys.length : match.secondary > 0
            if (!active) note(config, 'rejected', 'secondary-miss', detail)
          } else if (!active) {
            note(config, 'rejected', 'primary-miss', detail)
          }
        } catch (error) {
          note(config, 'rejected', 'match-error', { message: String(error instanceof Error ? error.message : error).slice(0, 120) })
          warn(`prompt-config-engine: 上下文激活 ${config.id} 匹配失败：${String(error instanceof Error ? error.message : error)}`)
          failed.add(config)
          continue
        }
      }
      if (!active) continue
      const probability = typeof activation.probability === 'number' && Number.isFinite(activation.probability) ? Math.max(0, Math.min(100, activation.probability)) : 100
      const current = previous?.generation === generation ? previous : { generation, roll: Math.random() * 100, last: previous?.last }
      state.set(config, current)
      const { roll } = current
      if (!sticky && activation.useProbability !== false && (probability <= 0 || roll >= probability)) {
        note(config, 'rejected', 'probability', { probability, roll })
        failed.add(config)
        continue
      }
      note(config, 'candidate', reason, { probability, useProbability: activation.useProbability !== false })
      candidates.push(config)
    }
    if (!candidates.length && !delayLevels.length) break
    const groups = new Map<string, Entry[]>()
    for (const config of candidates) {
      const names = String(config.params.activation.selectionGroup ?? '').split(',').map(name => name.trim()).filter(Boolean)
      if (!names.length) { selected.add(config); note(config, 'selected', 'ungrouped'); continue }
      if (names.some(name => occupied.has(name))) { note(config, 'rejected', 'group-occupied'); failed.add(config); continue }
      for (const name of names) { const members = groups.get(name) ?? []; members.push(config); groups.set(name, members) }
    }
    for (const [name, members] of groups) {
      if (occupied.has(name)) continue
      let remaining = members.filter(config => !failed.has(config) && !String(config.params.activation.selectionGroup).split(',').some(group => occupied.has(group.trim())))
      if (!remaining.length) continue
      const sticky = remaining.filter(config => stickyEntries.has(config))
      const scoreOut = new Set<Entry>()
      if (!sticky.length && remaining.some(config => config.params.activation.useGroupScoring === true)) {
        let scores
        try {
          scores = remaining.map(config => scoreOf(config, config.params.activation))
        } catch (error) {
          scores = undefined
          warn(`prompt-config-engine: 上下文激活分组评分失败：${String(error instanceof Error ? error.message : error)}`)
        }
        if (scores !== undefined) {
          const maxScore = Math.max(...scores)
          const survivors = []
          for (const [index, config] of remaining.entries()) {
            if (config.params.activation.useGroupScoring !== true || scores[index]! >= maxScore) { survivors.push(config); continue }
            note(config, 'rejected', 'group-score-lost', { group: name, score: scores[index], maxScore })
            scoreOut.add(config)
            failed.add(config)
          }
          remaining = survivors
          if (!remaining.length) continue
        }
      }
      const overriding = sticky.length ? sticky : remaining.filter(config => config.params.activation.groupOverride === true)
      const available = overriding.length ? overriding : remaining
      const weight = (config: Entry) => typeof config.params.activation.groupWeight === 'number' ? Math.max(0, config.params.activation.groupWeight) : 100
      let choice = available[0]!
      if (!overriding.length && available.length > 1) {
        const groupRoll = state.get(choice)!.groupRoll ??= Math.random()
        let roll = groupRoll * available.reduce((sum, config) => sum + weight(config), 0)
        for (const config of available) { roll -= weight(config); if (roll < 0) { choice = config; break } }
      }
      selected.add(choice)
      note(choice, 'selected', 'group-winner', { group: String(choice.params.activation.selectionGroup ?? '') })
      for (const group of String(choice.params.activation.selectionGroup).split(',').map(value => value.trim()).filter(Boolean)) occupied.add(group)
      for (const config of members) {
        if (config === choice || scoreOut.has(config)) continue
        note(config, 'rejected', 'group-lost', { group: name })
        failed.add(config)
      }
    }
    const added = candidates.filter(config => selected.has(config))
    if (!added.length && !delayLevels.length) break
    const previousLength = recursiveText.length
    for (const config of added) {
      const { tokenBudget, preventRecursion } = config.params.activation
      const recurse = config.contextActivationRecursive === true && preventRecursion !== true
      if (recurse || tokenBudget !== undefined) {
        try {
          const text = preview(config)
          if (!selected.reserve(config, text)) {
            failed.add(config)
            selected.delete(config)
            continue
          }
          if (recurse && text) recursiveText.push(text)
        } catch (error) {
          failed.add(config)
          selected.delete(config)
          note(config, 'rejected', 'preview-error')
          warn('prompt-config-engine: 上下文激活 ' + config.id + ' 正文预览失败：' + String(error instanceof Error ? error.message : error))
          continue
        }
      }
      const previous = state.get(config)!
      if (previous.last === undefined || chat.length >= previous.last + (config.params.activation.sticky ?? 0)) updates.set(config, { ...previous, last: chat.length })
    }
    if (recursiveText.length > previousLength) continue
    if (!delayLevels.length) break
    delayLevel = delayLevels.shift()!
  }
  return finish(selected)
}
