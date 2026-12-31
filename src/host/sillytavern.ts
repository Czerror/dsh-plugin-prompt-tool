import { createHash } from 'node:crypto'
import type { ModuleSpec } from './module-spec.ts'
import type { RuleDefinition } from '../shared/rules.ts'
import type { PromptConfigSpec } from './prompt-configs.ts'
import { compileRulePlan } from '../engine/rule-spec.ts'
import { mapRuleInjections, ruleInjections } from './rule-content.ts'
import { record as isRecord } from './module-write.ts'
import type {
  StConversionDiagnostic,
  StConversionEntryReport,
  StConversionReport,
} from '../shared/bridge-contract.ts'
import { splitTemplateArgument, transformTemplate } from '../engine/template-evaluation.ts'
import { isReservedInterpolationName, normalizeMacroSyntax } from '../engine/interpolate.ts'

const ST_CONVERTER_VERSION = 'st-to-native-rules/9'

const REPORT_ENTRY_LIMIT = 500
const REPORT_DIAGNOSTIC_LIMIT = 200

const ST_PRE_STEP_ROLE = 'user'
const ST_ROLE_DOWNGRADE_CODE = 'assistant-role-downgrade'

const SYSTEM_SECTION_SLOT = 100

const ST_WEB_TOOLS = ['web_search', 'web_fetch'] as const

function prepareStText(text: string, cardName = '', replaceNames = true): string {
  const name = cardName.trim()
  return transformTemplate(text, (body, expand) => {
    if (/^\s*(?:\/\/|(?:trim|ERA)(?=$|[:\s]))/i.test(body)) return ''
    if (/^char$/i.test(body)) return replaceNames && name ? name : '{{char}}'
    if (/^charifnotgroup$/i.test(body) && name) return replaceNames ? name : '{{char}}'
    if (replaceNames && /^user$/i.test(body)) return '用户'
    const [macro, args] = splitTemplateArgument(body)
    const operation = /^(set|add|get|inc|dec)(global)?var$/i.exec(macro.trim())
    if (operation && args !== undefined) return `{{${operation[2] ? 'global' : 'session.local'}.${operation[1]!.toLowerCase()}::${expand(args)}}}`
    return normalizeMacroSyntax(`{{${expand(body)}}}`) as string
  }).replace(/(?:\r?\n){3,}/g, '\n\n').trim()
}

function conversionCapabilities(hasActivation: boolean) {
  return [
    { use: 'plugin.rules' },
    { use: 'plugin.module-import' },
    ...(hasActivation ? [{ use: 'plugin.module-rules' }, { use: 'plugin.module-files' }] : []),
    { use: 'plugin.module-variables' },
    { use: 'plugin.custom-tools' },
  ]
}

function stWarnings(spec: ModuleSpec): string[] {
  const warnings = spec.meta?.stWarnings
  return Array.isArray(warnings) ? warnings.filter((value): value is string => typeof value === 'string') : []
}

export function conversionWarnings(spec: ModuleSpec): string[] {
  return stWarnings(spec).map(warning => `prompt-tool: ST 导入兼容提示：${warning}`)
}

type MergeIdMap = Map<number, Map<number, string>>

export function mergeStModulesWithReport(specs: ModuleSpec[]) {
  const rules: RuleDefinition[] = []
  const recursive = specs.some(spec => spec.contextActivationRecursive === true)
  let mixedRecursion = false
  const seen = new Set<string>()
  const idMap: MergeIdMap = new Map()
  const variables: Record<string, string> = {}
  const mergeVariables = (values: Record<string, string> = {}): void => {
    for (const [key, value] of Object.entries(values)) {
      if (Object.hasOwn(variables, key) && variables[key] !== value) {
        if (key !== 'char' || (variables[key] && value)) throw new TypeError(`模块变量 ${key} 存在不同值，请先显式改名再合并`)
        if (!value) continue
      }
      variables[key] = value
    }
  }
  for (const [sourceIndex, spec] of specs.entries()) {
    if (spec.variablesEnabled !== false) mergeVariables(spec.variables)
    const perSource = new Map<number, string>()
    const sequenceOf = (config: unknown): number => {
      const id = config !== null && typeof config === 'object' ? String((config as RuleDefinition).id ?? '') : ''
      const sequence = spec.configOrder?.[id]
      return typeof sequence === 'number' ? sequence : Number.MAX_SAFE_INTEGER
    }
    const ordered = (spec.rules ?? []).map((config, entryIndex) => ({ config, entryIndex }))
      .sort((left, right) => sequenceOf(left.config) - sequenceOf(right.config))
    for (const { config, entryIndex } of ordered) {
      if (config === null || typeof config !== 'object' || Array.isArray(config)) continue
      const entry = config as RuleDefinition
      const base = String(entry.id ?? '')
      if (base.length === 0) continue
      let id = base
      for (let suffix = 2; seen.has(id); suffix++) id = `${base}-${suffix}`
      seen.add(id)
      perSource.set(entryIndex, id)
      rules.push(mapRuleInjections({ ...entry, id }, payload => {
        const { variables: local, ...next } = payload
        if (spec.variablesEnabled !== false) mergeVariables(local)
        if (id !== base && typeof next.id === 'string') next.id += id.slice(base.length)
        if (next.strategy === 'context-activation' && isRecord(next.params?.activation) && next.params.activation.tokenBudget !== undefined) {
          next.params = { ...next.params, activation: { ...next.params.activation, budgetGroup: sourceIndex } }
        }
        if (recursive && spec.contextActivationRecursive !== true && next.strategy === 'context-activation') {
          const activation = next.params?.activation
          next.params = { ...next.params, activation: {
            ...(isRecord(activation) ? activation : {}), excludeRecursion: true, preventRecursion: true,
          } }
          mixedRecursion = true
        }
        return next
      }))
    }
    idMap.set(sourceIndex, perSource)
  }
  const warnings = [...new Set(specs.flatMap(stWarnings))]
  const diagnostics: StConversionDiagnostic[] = []
  if (mixedRecursion) {
    const message = '世界书的递归设置不同。开启递归的世界书共享扫描内容，其余世界书不参与递归扫描。'
    warnings.push(message)
    diagnostics.push({ code: 'st-mixed-recursion', field: 'recursive_scanning', severity: 'warning', message })
  }
  const capabilities = new Map(specs.flatMap(item => (item.capabilities ?? []).map(row => [row.use, row] as const)))
  const stripSuffix = (name: string): string => name.replace(/（SillyTavern 转换）$/, '')
  const spec: ModuleSpec = {
    id: specs.length > 1 ? specs.map((item) => item.id).join('-') : specs[0]!.id,
    name: specs.map((item) => stripSuffix(item.name)).join(' × ') + '（SillyTavern 合并）',
    version: '1.0.0',
    engineCompat: '>=0.4.2',
    meta: { source: 'sillytavern', ...(warnings.length > 0 ? { stWarnings: warnings } : {}) },
    ...(Object.keys(variables).length > 0 ? { variables } : {}),
    capabilities: [...capabilities.values()],
    ...(recursive ? { contextActivationRecursive: true } : {}),
    configOrder: Object.fromEntries(rules.map((rule, index) => [String(rule.id), index * 10])),
    rules,
  }
  return { spec, idMap, diagnostics }
}

interface StConversionOptions {
  characterId?: string
}

export interface StOrderGroupSummary {
  characterId: string
  entries: number
}

interface StOrderResolution {
  groups: Array<Record<string, unknown>>
  group?: Record<string, unknown>
  needsSelection?: StOrderGroupSummary[]
  error?: string
}

function resolveStOrder(record: Record<string, unknown>, options: StConversionOptions): StOrderResolution {
  if (!Array.isArray(record.prompt_order)) return { groups: [] }
  const groups = record.prompt_order.filter((entry): entry is Record<string, unknown> =>
    entry !== null && typeof entry === 'object' && Array.isArray(entry.order))
  const summaries = (list: Array<Record<string, unknown>>): StOrderGroupSummary[] =>
    list.map((entry) => ({ characterId: String(entry.character_id ?? ''), entries: (entry.order as unknown[]).length }))
  if (groups.length === 0) return { groups }
  const explicit = typeof options.characterId === 'string' && options.characterId.length > 0 ? options.characterId : undefined
  const fileCharacterId = record.character_id === undefined || record.character_id === null ? undefined : String(record.character_id)
  const find = (id: string | undefined): Record<string, unknown> | undefined =>
    id === undefined ? undefined : groups.find((entry) => String(entry.character_id) === id)
  let group = find(explicit)
  if (explicit !== undefined && group === undefined) {
    return { groups, needsSelection: summaries(groups), error: `SillyTavern prompt_order 不包含 character_id ${JSON.stringify(explicit)} 的顺序表` }
  }
  group ??= find(fileCharacterId)
  group ??= find('100001')
  if (group === undefined && groups.length === 1) [group] = groups
  if (group === undefined) {
    return {
      groups,
      ...(groups.length > 1
        ? { needsSelection: summaries(groups) }
        : {}),
    }
  }
  const picked = String(group.character_id ?? '')
  if (groups.filter((entry) => String(entry.character_id ?? '') === picked).length > 1) {
    return { groups, error: `SillyTavern prompt_order 中 character_id ${JSON.stringify(picked)} 重复，无法明确对应顺序表` }
  }
  return { groups, group }
}

export function stOrderSelectionState(card: unknown, options: StConversionOptions = {}):
  { needsSelection: true; candidates: StOrderGroupSummary[] }
  | { needsSelection: false; error?: string } {
  const record = isRecord(card) ? card : {}
  const resolved = resolveStOrder(record, options)
  if (resolved.error !== undefined) return { needsSelection: false, error: resolved.error }
  if (resolved.needsSelection !== undefined) return { needsSelection: true, candidates: resolved.needsSelection }
  return { needsSelection: false }
}

type StRecord = Record<string, unknown>

function promptOrder(record: StRecord, options: StConversionOptions) {
  // prompt_order（per-character 顺序 + 禁用标记）：ST 中 RELATIVE 注入的排列顺序
  // 完全由 prompt_order 数组顺序决定（injection_order 只对 in-chat 注入有效）。
  const orderIndex = new Map<string, number>()
  const orderEnabled = new Map<string, boolean>()
  const orderGroups: StConversionReport['orderGroups'] = []
  let ordered = false
  const resolved = resolveStOrder(record, options)
  if (resolved.error !== undefined) throw new TypeError(resolved.error)
  if (resolved.needsSelection !== undefined) throw new TypeError('SillyTavern prompt_order 包含多个角色，请提供 character_id 或导出全局预设')
  const { groups, group } = resolved
  for (const entry of groups) {
    orderGroups.push({ characterId: String(entry.character_id ?? ''), selected: entry === group, entries: (entry.order as unknown[]).length })
  }
  if (Array.isArray(record.prompt_order)) {
    const order = group === undefined ? record.prompt_order : group.order as unknown[]
    ordered = group !== undefined || order.some(entry => entry !== null && typeof entry === 'object' && typeof (entry as Record<string, unknown>).identifier === 'string')
    let rank = 0
    for (const entry of order as Array<Record<string, unknown>>) {
      if (entry === null || typeof entry !== 'object') continue
      const id = typeof entry.identifier === 'string' ? entry.identifier : ''
      if (id.length === 0) continue
      if (!orderIndex.has(id)) orderIndex.set(id, rank)
      orderEnabled.set(id, entry.enabled === true)
      rank += 1
    }
  }
  return { orderIndex, orderEnabled, orderGroups, ordered }
}

type Conversion = ReturnType<typeof createConversion>
type Injection = Omit<PromptConfigSpec, 'layer'> & { layer: 'system-section' | 'pre-step' }

function createConversion(record: StRecord, order: ReturnType<typeof promptOrder>) {
  const rules: RuleDefinition[] = []
  const sequence = new Map<string, number>()
  const droppedMarkers: string[] = []
  const diagnostics: StConversionDiagnostic[] = []
  const reportEntries: StConversionEntryReport[] = []
  const diagnosticKeys = new Set<string>()
  const mixedWrites = new Set<string>()
  const warnings = new Set<string>()
  const classifications = { equivalent: 0, degraded: 0, unsupported: 0, excluded: 0 }
  let needsReview = 0
  let reportTruncated = false
  const note = (code: string, message: string, extra: { entryId?: string; field?: string } = {}, severity: StConversionDiagnostic['severity'] = 'warning'): void => {
    const key = JSON.stringify([code, extra.entryId])
    if (diagnosticKeys.has(key)) return
    diagnosticKeys.add(key)
    if (severity === 'warning') {
      needsReview += 1
      warnings.add(message)
    }
    if (diagnostics.length >= REPORT_DIAGNOSTIC_LIMIT) { reportTruncated = true; return }
    diagnostics.push({
      code, severity, message,
      ...(extra.entryId !== undefined ? { entryId: extra.entryId } : {}),
      ...(extra.field !== undefined ? { field: extra.field } : {}),
    })
  }
  const recordEntry = (entry: StConversionEntryReport): void => {
    if (entry.targetId && mixedWrites.has(entry.targetId)) {
      entry.classification = 'unsupported'
      entry.codes.push('mixed-variable-writes')
      if (!entry.codes.includes('disabled')) entry.codes.push('disabled')
      note('st-mixed-variable-writes', '同一条模板不能同时写入会话变量和全局变量。该规则已禁用，请拆分后再启用。', { entryId: entry.sourceId })
    }
    for (const key of Object.keys(entry) as Array<keyof StConversionEntryReport>) if (entry[key] === undefined) delete entry[key]
    classifications[entry.classification] += 1
    if (reportEntries.length >= REPORT_ENTRY_LIMIT) { reportTruncated = true; return }
    reportEntries.push(entry.targetId === undefined ? entry : { ...entry, targetIndex: rules.length - 1 })
  }
  const noteInfo = (code: string, message: string, extra: { entryId?: string; field?: string } = {}): void => {
    note(code, message, extra, 'info')
  }
  const body = isRecord(record.data) ? record.data : record
  const extensions = isRecord(body.extensions) ? body.extensions : undefined
  if (extensions && Object.keys(extensions).some(key => /helper|script|regex|tavern/i.test(key))) {
    note('st-extension-scripts', 'ST 扩展脚本与正则不执行，依赖它们的界面或状态更新需要单独适配', { field: 'extensions' })
  }
  const bodyText = (key: string): string => typeof body[key] === 'string' ? body[key].trim() : ''
  const sourceName = (typeof record.name === 'string' && record.name.trim().length > 0 ? record.name.trim()
    : typeof body.name === 'string' && body.name.trim().length > 0 ? (body.name as string).trim() : '')
  const cardName = record.prompts !== undefined || body.entries !== undefined ? '' : sourceName
  const variables: Record<string, string> = {}
  const clean = (text: string): string => prepareStText(text, cardName)
  function inject({ name, enabled, ...payload }: Injection) {
    const { id, layer, params } = payload
    if (payload.text && /\{\{\s*session(?:\.local)?\.(?:set|add|inc|dec)\s*::/.test(payload.text)
      && /\{\{\s*global\.(?:set|add|inc|dec)\s*::/.test(payload.text)) {
      enabled = false
      mixedWrites.add(id)
    }
    payload.params = { ...params, source: params?.source ?? { format: 'sillytavern', id, original: {} }, templateEvaluation: true }
    sequence.set(id, payload.order ?? 0)
    rules.push({ id, layer, ...(name === undefined ? {} : { name }), ...(enabled === undefined ? {} : { enabled }),
      then: [{ id: 'inject', kind: 'inject-text', config: payload }] })
  }
  const report = (baseName: string): StConversionReport => ({
    converter: ST_CONVERTER_VERSION,
    sourceName: baseName,
    orderGroups: order.orderGroups,
    entries: reportEntries,
    diagnostics,
    summary: {
      inputs: rules.length + classifications.excluded,
      converted: rules.length,
      disabled: rules.filter(rule => rule.enabled === false).length,
      excluded: classifications.excluded,
      unsupported: classifications.unsupported,
      degraded: classifications.degraded,
      needsReview,
    },
    ...(reportTruncated ? { truncated: true } : {}),
  })
  return { body, extensions, bodyText, cardName, sourceName, clean, variables, rules, sequence, order, droppedMarkers,
    note, noteInfo, recordEntry, inject, warnings, report }
}

function addCharacterSections({ bodyText, cardName, clean, variables, inject, recordEntry, noteInfo }: Conversion) {
  if (cardName) variables.char = cardName
  for (const key of ['description', 'personality', 'scenario', 'persona'] as const) {
    const value = bodyText(key)
    if (value.length > 0) variables[key] = clean(value)
  }
  // ST 的世界书扫描字段来自 globalScanData（script.js:4626-4634）：creatorNotes 取
  // data.creator_notes、characterDepthPrompt 取 data.extensions.depth_prompt.prompt。
  const creatorNotes = bodyText('creator_notes')
  if (creatorNotes.length > 0) variables.creator_notes = clean(creatorNotes)
  const characterDefinition = [bodyText('description'), bodyText('personality'), bodyText('scenario')]
    .filter((text) => text.length > 0).join('\n\n')
  const characterDefinitionClean = clean(characterDefinition)
  if (characterDefinitionClean.length > 0) {
    inject({ id: 'character-definition', name: '角色设定', strategy: 'static', order: -30, text: characterDefinitionClean, layer: 'system-section', mergeMode: 'merged' })
    recordEntry({ sourceId: 'description/personality/scenario', sourceIndex: 0, targetId: 'character-definition',
      layer: 'system-section', order: -30, classification: 'equivalent', codes: [] })
  }
  const systemPrompt = bodyText('system_prompt')
  const systemPromptClean = clean(systemPrompt)
  if (systemPromptClean.length > 0) {
    inject({ id: 'system-prompt', name: '系统提示', strategy: 'static', order: -20, text: systemPromptClean, layer: 'system-section', mergeMode: 'merged' })
    recordEntry({ sourceId: 'system_prompt', sourceIndex: 0, targetId: 'system-prompt',
      layer: 'system-section', order: -20, classification: 'equivalent', codes: [] })
  }
  const postHistory = bodyText('post_history_instructions')
  const postHistoryClean = clean(postHistory)
  if (postHistoryClean.length > 0) {
    inject({ id: 'post-history-instructions', name: '后续指令', strategy: 'static', order: -10, text: postHistoryClean, layer: 'system-section', mergeMode: 'merged' })
    noteInfo('st-post-history', 'ST post_history_instructions 放入 system-section，不等于历史后覆盖', { entryId: 'post-history-instructions', field: 'post_history_instructions' })
    recordEntry({ sourceId: 'post_history_instructions', sourceIndex: 0, targetId: 'post-history-instructions',
      layer: 'system-section', order: -10, classification: 'degraded', codes: ['post-history-position'] })
  }
}

function addDialogueExamples({ bodyText, cardName, clean, inject, recordEntry, noteInfo }: Conversion) {
  const examples = bodyText('mes_example')
  if (examples.length > 0) {
    const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const marker = new RegExp(`(?:^|\\n)\\s*(\\{\\{user\\}\\}|\\{\\{char\\}\\}|user|assistant${cardName ? `|${escape(cardName)}` : ''})\\s*:\\s*`, 'gi')
    let index = 0
    let exampleDowngraded = false
    for (const block of examples.split(/<START>/gi).filter(text => text.trim().length > 0)) {
      const turns = [...block.matchAll(marker)]
      const parts = turns.length > 0 ? turns.map((turn, at) => ({
        role: /^(?:\{\{user\}\}|user)$/i.test(turn[1]!) ? 'user' : 'assistant',
        text: block.slice(turn.index! + turn[0].length, turns[at + 1]?.index),
      })) : [{ role: 'user', text: block }]
      for (const part of parts) {
        const text = clean(part.text)
        if (!text) continue
        const entryIndex = ++index
        const targetId = `dialogue-example-${entryIndex}`
        const order = -60 + entryIndex / 1000
        const downgraded = part.role === 'assistant'
        exampleDowngraded ||= downgraded
        inject({ id: targetId, name: `示例对话 ${entryIndex}`, strategy: 'static', text,
          layer: 'pre-step', role: 'user', position: 'before-all', dedupe: 'session', order,
          params: { source: { format: 'sillytavern', id: 'mes_example', original: { field: 'mes_example', role: part.role } } } })
        recordEntry({ sourceId: `mes_example[${entryIndex}]`, sourceIndex: entryIndex - 1, targetId,
          layer: 'pre-step', order, role: 'user', position: 'before-all',
          classification: downgraded ? 'degraded' : 'equivalent',
          codes: downgraded ? [ST_ROLE_DOWNGRADE_CODE] : [] })
      }
    }
    if (exampleDowngraded) {
      noteInfo('st-example-role', 'DSH pre-step 只接受 user 角色：示例对话的 assistant 轮次降级为 user，原角色保留在 source.original.role', { entryId: 'mes_example', field: 'mes_example' })
    }
  }
}

function worldBookOptions(book: StRecord, entry: StRecord) {
  const ext = isRecord(entry.extensions) ? entry.extensions : {}
  const option = (...names: string[]): unknown => {
    for (const scope of [ext, entry]) {
      for (const name of names) if (scope[name] !== undefined) return scope[name]
    }
    return undefined
  }
  const position = option('position') ?? (entry.position === 'after_char' ? 1 : 0)
  const activation: Record<string, unknown> = {
    scan: 'history',
    selective: entry.selective === true,
    scanDepth: option('scan_depth', 'scanDepth') ?? book.scan_depth ?? 2,
  }
  if (book.token_budget !== undefined) {
    activation.tokenBudget = book.token_budget
    if (option('ignore_budget', 'ignoreBudget') === true) activation.ignoreBudget = true
  }
  const original: Record<string, unknown> = { ...entry, position, depth: option('depth') ?? 4, role: option('role') ?? 0,
    ...(book.recursive_scanning === undefined ? {} : { recursive_scanning: book.recursive_scanning }) }
  for (const [target, source] of Object.entries({ probability: 'probability', useProbability: 'useProbability', selectionGroup: 'group',
    groupOverride: 'group_override', groupWeight: 'group_weight', sticky: 'sticky', cooldown: 'cooldown', delay: 'delay',
    excludeRecursion: 'exclude_recursion', preventRecursion: 'prevent_recursion',
    delayUntilRecursion: 'delay_until_recursion', useGroupScoring: 'use_group_scoring',
  })) {
    const value = option(source, target, ...(target === 'useProbability' ? ['use_probability'] : []))
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') activation[target] = value
  }
  const scanVariables = [
    ['match_character_description', 'matchCharacterDescription', 'description'], ['match_character_personality', 'matchCharacterPersonality', 'personality'],
    ['match_scenario', 'matchScenario', 'scenario'], ['match_persona_description', 'matchPersonaDescription', 'persona'],
    ['match_creator_notes', 'matchCreatorNotes', 'creator_notes'], ['match_character_depth_prompt', 'matchCharacterDepthPrompt', 'depth_prompt'],
  ].filter(([snake, camel]) => option(snake!, camel!) === true).map(([, , key]) => key!)
  if (scanVariables.length > 0) activation.scanVariables = scanVariables
  return { option, position, activation, original }
}

function worldBookControls({ note, noteInfo }: Conversion, sourceId: string,
  { position, original, option }: ReturnType<typeof worldBookOptions>, onlyAutomation: boolean) {
  const sourceRole = original.role
  const filterSource = isRecord(original.characterFilter) ? original.characterFilter : undefined
  const filterNames = Array.isArray(filterSource?.names) ? filterSource.names as unknown[] : []
  const filterTags = Array.isArray(filterSource?.tags) ? filterSource.tags as unknown[] : []
  if (filterSource !== undefined) {
    original.characterFilter = {
      ...filterSource,
      ...(Array.isArray(filterSource.names) ? { names: [...filterSource.names as unknown[]] } : {}),
      ...(Array.isArray(filterSource.tags) ? { tags: [...filterSource.tags as unknown[]] } : {}),
    }
  }
  const entryCodes: string[] = []
  if (filterNames.length > 0 || filterTags.length > 0) {
    entryCodes.push('character-filter-unsupported')
    note('st-worldbook-character-filter', '角色和标签过滤失效，启用后任意角色均可能命中', { entryId: sourceId, field: 'characterFilter' })
  }
  if (position === 4) {
    entryCodes.push('depth-collapsed')
    note('st-worldbook-depth', 'ST 世界书深度位置无法映射到持久历史：保留 position/depth/role，降级为当前消息批末尾', { entryId: sourceId, field: 'position' })
  } else if (![0, 1, 'before_char', 'after_char'].includes(position as number | string)) {
    entryCodes.push('position-downgraded')
    note('st-worldbook-position', 'ST 世界书特殊插入点暂不可用：保留来源位置，降级为当前消息批头部', { entryId: sourceId, field: 'position' })
  }
  if (sourceRole === 0) {
    entryCodes.push('system-role-downgrade')
    note('st-worldbook-role', 'DSH pre-step 不接受 system 角色：世界书 system 消息降级为 user，原角色保留在 source.original', { entryId: sourceId, field: 'role' })
  } else if (sourceRole === 2) {
    entryCodes.push(ST_ROLE_DOWNGRADE_CODE)
    noteInfo('st-worldbook-role-assistant', 'DSH pre-step 只接受 user 角色：世界书 assistant 消息降级为 user，原角色保留在 source.original.role', { entryId: sourceId, field: 'role' })
  }
  const rawAutomationId = option('automation_id', 'automationId')
  const rawOutletName = option('outlet_name', 'outletName')
  const automationId = typeof rawAutomationId === 'string' ? rawAutomationId.trim() : ''
  const outletName = typeof rawOutletName === 'string' ? rawOutletName.trim() : ''
  if (automationId.length > 0) original.automationId = rawAutomationId
  if (outletName.length > 0) original.outletName = rawOutletName
  const unsupportedControl = position === 7 || option('vectorized') === true || outletName.length > 0
    || (Array.isArray(option('triggers')) && (option('triggers') as unknown[]).length > 0)
  if (unsupportedControl) {
    entryCodes.push('unsupported-controls')
    note('st-worldbook-controls', 'ST 世界书向量、outlet 或生成类型控制不受支持：已禁用该规则，原始控制项仅作来源记录', { entryId: sourceId, field: 'extensions' })
  }
  if (automationId.length > 0) {
    entryCodes.push('automation-dependent')
    note('st-worldbook-automation', onlyAutomation
      ? '该条目依赖 STscript 自动化触发，本项目不执行自动化；它没有主键也非常驻，因此不会自动注入'
      : '该条目依赖 STscript 自动化触发，本项目不执行自动化', { entryId: sourceId, field: 'automationId' })
  }
  return { entryCodes, unsupportedControl }
}

function addWorldBookEntry(conversion: Conversion, book: StRecord, entry: StRecord, index: number) {
  const { inject, recordEntry, clean, cardName } = conversion
  const content = clean(typeof entry.content === 'string' ? entry.content : '')
  const sourceId = String(entry.id ?? entry.uid ?? index)
  if (content.length === 0) {
    recordEntry({ sourceId, sourceIndex: index, classification: 'excluded', codes: ['empty-content'] })
    return
  }
  const comment = typeof entry.comment === 'string' && entry.comment.trim().length > 0
    ? entry.comment.trim() : `世界书 ${String(entry.id ?? entry.uid ?? index)}`
  const rawKeys = entry.keys ?? entry.key
  const keys = Array.isArray(rawKeys) ? rawKeys.map(key => prepareStText(String(key), cardName, false)).filter((key) => key.trim().length > 0) : []
  const rawSecondary = entry.secondary_keys ?? entry.keysecondary
  const secondaryKeys = Array.isArray(rawSecondary)
    ? rawSecondary.map(key => prepareStText(String(key), cardName, false)).filter((key) => key.trim().length > 0) : []
  const constant = entry.constant === true || entry.add_always === true
  const enabled = entry.disable !== undefined ? entry.disable !== true : entry.enabled !== false
  const stOrder = typeof entry.insertion_order === 'number'
    ? entry.insertion_order
    : (typeof entry.order === 'number' ? entry.order : 100)
  const controls = worldBookOptions(book, entry)
  const { option, position, activation, original } = controls
  const { entryCodes, unsupportedControl } = worldBookControls(conversion, sourceId, controls, !keys.length && !secondaryKeys.length && !constant)
  if (activation.tokenBudget !== undefined) entryCodes.push('estimated-token-budget')
  if (enabled === false || unsupportedControl) entryCodes.push('disabled')
  const logic = option('selectiveLogic', 'selective_logic') ?? 0
  if (typeof logic !== 'number' || !Number.isInteger(logic) || logic < 0 || logic > 3) throw new TypeError(`ST entry ${sourceId}: invalid selectiveLogic`)
  inject({
    id: `lore-${sourceId}`, name: comment, enabled: enabled && !unsupportedControl,
    strategy: 'context-activation', layer: 'pre-step', order: stOrder, text: content,
    params: { constant, keys, secondaryKeys, wordBoundary: 'ascii-token',
      selectiveLogic: ['AND_ANY', 'NOT_ALL', 'NOT_ANY', 'AND_ALL'][logic],
      ...(option('case_sensitive', 'caseSensitive') === true ? { caseSensitive: true } : {}),
      ...(option('match_whole_words', 'matchWholeWords') === true ? { wholeWords: true } : {}),
      activation, source: { format: 'sillytavern', id: sourceId, original },
    },
    role: ST_PRE_STEP_ROLE, position: position === 4 ? 'after-all' : 'before-all',
  })
  recordEntry({ sourceId, sourceIndex: index, targetId: `lore-${sourceId}`,
    layer: 'pre-step', order: stOrder, role: ST_PRE_STEP_ROLE,
    position: position === 4 ? 'after-all' : 'before-all',
    classification: entryCodes.includes('unsupported-controls') ? 'unsupported'
      : entryCodes.some((code) => code !== 'disabled') ? 'degraded' : 'equivalent',
    codes: entryCodes })
}

function addWorldBook(conversion: Conversion) {
  const { body } = conversion
  const book = body.character_book ?? (body.entries !== undefined ? body : undefined)
  if (!isRecord(book)) return
  if (book.token_budget !== undefined) {
    conversion.note('st-token-budget', '世界书 token_budget 按 DSH 单条消息估算，可能与 ST 分词结果不同。宿主缺少估算服务时跳过受预算限制的条目。', { field: 'token_budget' })
  }
  const { entries } = book
  const list = Array.isArray(entries) ? entries : isRecord(entries) ? Object.values(entries).filter(isRecord) : []
  for (const [index, entry] of list.entries()) {
    if (isRecord(entry)) addWorldBookEntry(conversion, book, entry, index)
  }
  return book.recursive_scanning
}

function addDepthAndGreetings({ body, extensions, clean, variables, inject, recordEntry, noteInfo, bodyText }: Conversion) {
  const depthPromptRaw = extensions?.depth_prompt
  const depthPromptSource = depthPromptRaw !== null && typeof depthPromptRaw === 'object' && !Array.isArray(depthPromptRaw)
    ? depthPromptRaw as Record<string, unknown> : undefined
  const depthPromptText = typeof depthPromptSource?.prompt === 'string' ? clean(depthPromptSource.prompt) : ''
  if (depthPromptText.length > 0) {
    variables.depth_prompt = depthPromptText
    const order = -50
    inject({
      id: 'st-depth-prompt', name: '角色深度提示词', strategy: 'static', enabled: false, order,
      text: depthPromptText, layer: 'pre-step', mergeMode: 'merged', role: ST_PRE_STEP_ROLE,
      position: 'before-all', dedupe: 'none',
      params: { source: { format: 'sillytavern', id: 'extensions.depth_prompt', original: { field: 'extensions.depth_prompt', depth: depthPromptSource?.depth ?? 4, role: depthPromptSource?.role ?? 'system' } } },
    })
    recordEntry({ sourceId: 'extensions.depth_prompt', sourceIndex: 0, targetId: 'st-depth-prompt',
      layer: 'pre-step', order, role: ST_PRE_STEP_ROLE, position: 'before-all',
      classification: 'degraded', codes: ['depth-collapsed', 'disabled'] })
    noteInfo('st-depth-prompt', '角色深度提示词默认停用。启用后以 user 插入消息批开头，不按原深度投递。', { entryId: 'st-depth-prompt', field: 'extensions.depth_prompt' })
  }
  const firstMes = clean(bodyText('first_mes'))
  if (firstMes.length > 0) {
    inject({
      id: 'first-mes', name: '开场白', strategy: 'static', order: -40, text: firstMes,
      layer: 'pre-step', mergeMode: 'merged', role: ST_PRE_STEP_ROLE, position: 'before-all', dedupe: 'session',
      params: { source: { format: 'sillytavern', id: 'first_mes', original: { field: 'first_mes', role: 'assistant' } } },
    })
    recordEntry({ sourceId: 'first_mes', sourceIndex: 0, targetId: 'first-mes',
      layer: 'pre-step', order: -40, role: ST_PRE_STEP_ROLE, position: 'before-all',
      classification: 'degraded', codes: [ST_ROLE_DOWNGRADE_CODE] })
    noteInfo('st-first-mes-role', 'DSH pre-step 只接受 user 角色：ST 开场白降级为 user，原角色保留在 source.original.role', { entryId: 'first_mes', field: 'first_mes' })
  }
  const alternateGreetings = Array.isArray(body.alternate_greetings)
    ? (body.alternate_greetings as unknown[]).map((item) => typeof item === 'string' ? item : '').map(clean).filter((item) => item.length > 0)
    : []
  if (alternateGreetings.length > 0) {
    noteInfo('st-alternate-greetings-role', 'DSH pre-step 只接受 user 角色：备用开场白降级为 user，原角色保留在 source.original.role', { entryId: 'alternate_greetings', field: 'alternate_greetings' })
  }
  for (const [index, greeting] of alternateGreetings.entries()) {
    const targetId = `first-mes-${index + 2}`
    const order = -40 + index + 1
    inject({
      id: targetId,
      name: `开场白 ${index + 2}`,
      strategy: 'static',
      enabled: false,
      order,
      text: greeting,
      layer: 'pre-step',
      mergeMode: 'merged',
      role: ST_PRE_STEP_ROLE,
      position: 'before-all',
      dedupe: 'session',
      params: { source: { format: 'sillytavern', id: `alternate_greetings[${index}]`, original: { field: `alternate_greetings[${index}]`, role: 'assistant' } } },
    })
    recordEntry({ sourceId: `alternate_greetings[${index}]`, sourceIndex: index, targetId,
      layer: 'pre-step', order, role: ST_PRE_STEP_ROLE, position: 'before-all',
      classification: 'degraded', codes: [ST_ROLE_DOWNGRADE_CODE] })
  }
}

function addPresetPrompts({ inject, recordEntry, sequence, order, droppedMarkers, clean, note, noteInfo }: Conversion, record: StRecord) {
  const { orderIndex, orderEnabled, ordered } = order
  const prompts = Array.isArray(record.prompts) ? record.prompts.filter(isRecord) : []
  for (const [index, prompt] of prompts.entries()) {
    const rawId = typeof prompt.identifier === 'string' ? prompt.identifier : ''
    const sourceId = rawId.length > 0 ? rawId : `prompt-${index + 1}`
    if (prompt.marker === true || rawId === 'SPresetSettings') {
      if (rawId.length > 0) droppedMarkers.push(rawId)
      recordEntry({ sourceId, sourceIndex: index, classification: 'excluded', codes: ['marker-dropped'] })
      continue
    }
    const content = clean(typeof prompt.content === 'string' ? prompt.content : '')
    if (content.length === 0) {
      recordEntry({ sourceId, sourceIndex: index, classification: 'excluded', codes: ['empty-content'] })
      continue
    }
    const id = rawId.length > 0 && !/^[0-9a-f-]{36}$/i.test(rawId) ? rawId : `st-prompt-${index + 1}`
    const stRole = typeof prompt.role === 'string' ? prompt.role : 'system'
    const preStep = stRole !== 'system'
    const injectionPosition = prompt.injection_position ?? 0
    const position = injectionPosition === 0 ? 'before-all' : 'after-user'
    const roleDowngraded = preStep && stRole !== 'user'
    const systemPromptFlag = prompt.system_prompt === true
    const rank = ((rawId.length > 0 ? orderIndex.get(rawId) : undefined) ?? (ordered ? orderIndex.size + index : index)) * 10
    const base = {
      id,
      name: typeof prompt.name === 'string' && prompt.name.length > 0 ? prompt.name : id,
      enabled: (ordered ? orderEnabled.get(rawId) === true : prompt.enabled !== false)
        && !(Array.isArray(prompt.injection_trigger) && prompt.injection_trigger.length > 0),
      strategy: 'static',
      ...(preStep ? {} : { order: SYSTEM_SECTION_SLOT }),
      text: content,
      params: { source: { format: 'sillytavern', id: sourceId, original: {
        position: injectionPosition, depth: prompt.injection_depth ?? 4,
        order: prompt.injection_order ?? 100, role: stRole,
        ...(Array.isArray(prompt.injection_trigger) ? { triggers: prompt.injection_trigger } : {}),
        ...(systemPromptFlag ? { systemPrompt: true } : {}),
      } } },
    }
    const codes: string[] = []
    if (systemPromptFlag) {
      noteInfo('st-prompt-system-flag', 'ST 的 prompts[].system_prompt 只标记内置/全局 prompt，不改变发送角色：本条仍按 role 分层', { entryId: sourceId, field: 'system_prompt' })
    }
    if (roleDowngraded) {
      codes.push(ST_ROLE_DOWNGRADE_CODE)
      noteInfo('st-prompt-role', 'DSH pre-step 只接受 user 角色：ST prompt 的 assistant/model 角色降级为 user，原角色保留在 source.original.role', { entryId: sourceId, field: 'role' })
    }
    if (injectionPosition === 1) {
      codes.push('depth-collapsed')
      note('st-prompt-depth', 'ST prompt 深度注入暂按 DSH 插入点降级，原 position/depth/order/role 保留在 source.original', { entryId: sourceId, field: 'injection_position' })
    }
    if (Array.isArray(prompt.injection_trigger) && prompt.injection_trigger.length > 0) {
      codes.push('generation-trigger')
      note('st-prompt-triggers', 'ST prompt 的生成类型触发条件不受支持：已禁用该规则，原值保留在 source.original.triggers', { entryId: sourceId, field: 'injection_trigger' })
    }
    if (base.enabled === false) codes.push(ordered && orderIndex.get(rawId) === undefined ? 'not-in-order-group' : 'disabled')
    if (!preStep) {
      inject({ ...base, layer: 'system-section', mergeMode: 'merged' })
    } else {
      inject({
        ...base,
        layer: 'pre-step',
        mergeMode: 'merged',
        role: ST_PRE_STEP_ROLE,
        position,
        dedupe: 'none',
      })
    }
    sequence.set(id, rank)
    recordEntry({ sourceId, sourceIndex: index, targetId: id,
      layer: preStep ? 'pre-step' : 'system-section', order: base.order,
      role: preStep ? ST_PRE_STEP_ROLE : undefined,
      position: preStep ? position : undefined,
      classification: codes.includes('depth-collapsed') || codes.includes('generation-trigger') || roleDowngraded ? 'degraded' : 'equivalent',
      codes })
  }
}

function registerVariables({ rules, variables, note }: Conversion) {
  const MACRO_RE = /\{\{([A-Za-z0-9_.\u4e00-\u9fff-]+)\}\}/g
  const declaredKeys = new Set(Object.keys(variables).map((key) => key.toLowerCase()))
  const knownKeys = new Set(declaredKeys)
  const hasMacroSource = (key: string): boolean =>
    declaredKeys.has(key.toLowerCase()) || isReservedInterpolationName(key)
  const registerMacros = (raw: unknown): string[] => {
    const missing: string[] = []
    MACRO_RE.lastIndex = 0
    for (const match of String(raw).matchAll(MACRO_RE)) {
      const key = match[1]!
      if (hasMacroSource(key)) continue
      missing.push(key)
      const lower = key.toLowerCase()
      if (!knownKeys.has(lower)) { knownKeys.add(lower); variables[key] = '' }
    }
    return missing
  }
  const KEY_MACRO_MESSAGE = '世界书触发键含未解析的 ST 宏：已登记为空占位，在「模块变量」中赋值后该键才会命中'
  let hasActivation = false
  for (const { config } of ruleInjections(rules)) {
    const { params } = config
    if (config.text) registerMacros(config.text)
    if (config.strategy !== 'context-activation' || !params || !isRecord(params.source)) continue
    hasActivation = true
    const entryId = String(params.source.id)
    for (const field of ['keys', 'secondaryKeys'] as const) {
      const keys = params[field]
      if (Array.isArray(keys) && keys.flatMap(registerMacros).length) note('st-key-macro', KEY_MACRO_MESSAGE, { entryId, field })
    }
  }
  return hasActivation
}

export function convertStToModuleWithReport(
  card: unknown,
  baseName: string,
  options: StConversionOptions = {},
): { spec: ModuleSpec; report: StConversionReport } {
  const record = isRecord(card) ? card : {}
  const conversion = createConversion(record, promptOrder(record, options))
  addCharacterSections(conversion)
  addDialogueExamples(conversion)
  const recursive = addWorldBook(conversion)
  addDepthAndGreetings(conversion)
  addPresetPrompts(conversion, record)
  const { sourceName, variables, sequence, droppedMarkers, noteInfo, rules, warnings } = conversion
  if (record.enable_web_search === true) {
    noteInfo('st-web-search-preset-provided', 'enable_web_search: true —— web 工具行已从模块库退役，本插件不再组装；请确认会话预设装配了 web 工具', { field: 'enable_web_search' })
  }
  const hasActivation = registerVariables(conversion)
  const report = conversion.report(baseName)
  const configOrder = Object.fromEntries([...sequence].sort((a, b) => a[1] - b[1]).map(([id], index) => [id, index * 10]))
  if (record.enable_web_search === false) {
    rules.push(
      { id: 'st-web-visibility', then: [{ id: 'st-web-visibility', kind: 'tool-visibility', deny: [...ST_WEB_TOOLS] }] },
    )
  }
  if (rules.some(rule => rule.layer === 'system-section')) {
    let id = 'st-persona'
    for (let suffix = 2; rules.some(rule => rule.id === id); suffix++) id = `st-persona-${suffix}`
    rules.push({ id, then: [{ id: 'persona', kind: 'persona', prefix: '', complete: false }] })
  }
  compileRulePlan(rules, { contextActivationRecursive: recursive === true })
  const stWarnings = [...warnings]
  const spec: ModuleSpec = {
    id: stModuleId(baseName),
    name: `${sourceName || baseName}（SillyTavern 转换）`,
    version: '1.0.0',
    engineCompat: '>=0.4.2',
    meta: {
      source: 'sillytavern',
      ...(stWarnings.length > 0 ? { stWarnings } : {}),
      ...(droppedMarkers.length > 0 ? { stDroppedMarkers: droppedMarkers } : {}),
    },
    ...(Object.keys(variables).length > 0 ? { variables } : {}),
    capabilities: conversionCapabilities(hasActivation),
    ...(hasActivation && typeof recursive === 'boolean' ? { contextActivationRecursive: recursive } : {}),
    configOrder,
    rules,
  }
  return { spec, report }
}

interface MergeReportSource {
  sourceName: string
  idMap?: Map<number, string>
}

export function mergeStConversionReports(
  reports: StConversionReport[],
  sources: MergeReportSource[] = [],
  mergeDiagnostics: StConversionDiagnostic[] = [],
): StConversionReport {
  const finalIdOf = (sourceIndex: number, entry: StConversionEntryReport): string | undefined => {
    if (entry.targetIndex === undefined) return undefined
    return sources[sourceIndex]?.idMap?.get(entry.targetIndex)
  }
  const entries = reports.flatMap((report, sourceIndex) => report.entries.map((entry) => {
    const source = sources[sourceIndex]
    const finalId = finalIdOf(sourceIndex, entry)
    return {
      ...entry,
      ...(source === undefined ? {} : { sourceName: source.sourceName, sourceFileIndex: sourceIndex }),
      ...(finalId === undefined ? {} : { targetId: finalId }),
    }
  })).slice(0, REPORT_ENTRY_LIMIT)
  const diagnostics = mergeDiagnostics.concat(reports.flatMap((report, sourceIndex) => report.diagnostics.map((item) => {
    if (item.entryId === undefined) return item
    const entry = report.entries.find((candidate) => candidate.sourceId === item.entryId)
    const finalId = entry === undefined ? undefined : finalIdOf(sourceIndex, entry)
    return finalId === undefined ? item : { ...item, targetId: finalId }
  }))).slice(0, REPORT_DIAGNOSTIC_LIMIT)
  const total = (pick: (summary: StConversionReport['summary']) => number): number =>
    reports.reduce((sum, report) => sum + pick(report.summary), 0)
  return {
    converter: ST_CONVERTER_VERSION,
    sourceName: reports.map((report) => report.sourceName).join(' + '),
    orderGroups: reports.flatMap((report) => report.orderGroups),
    entries,
    diagnostics,
    summary: {
      inputs: total((summary) => summary.inputs),
      converted: total((summary) => summary.converted),
      disabled: total((summary) => summary.disabled),
      excluded: total((summary) => summary.excluded),
      unsupported: total((summary) => summary.unsupported),
      degraded: total((summary) => summary.degraded),
      needsReview: total((summary) => summary.needsReview) + mergeDiagnostics.filter(item => item.severity === 'warning').length,
    },
    ...(reports.some((report) => report.truncated === true)
      || reports.flatMap((report) => report.entries).length > entries.length
      || mergeDiagnostics.length + reports.flatMap((report) => report.diagnostics).length > diagnostics.length ? { truncated: true } : {}),
  }
}

export function stModuleId(baseName: string): string {
  const slug = baseName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return slug || `st-${createHash('sha1').update(baseName).digest('hex').slice(0, 6)}`
}
