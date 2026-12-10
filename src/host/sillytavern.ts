import { createHash } from 'node:crypto'
import type { ModuleSpec } from './module-spec.ts'
import type { RuleDefinition } from '../shared/rules.ts'
import type { PromptConfigSpec } from './prompt-configs.ts'
import { promptConfigToRule } from './rule-builder.ts'
import { compileRules } from '../../engine/rule-spec.mjs'
import { mapRuleInjections, ruleInjections } from './rule-content.ts'
import { readModuleLayerSettings } from './module-layer-settings.ts'
import type {
  StConversionDiagnostic,
  StConversionEntryReport,
  StConversionReport,
} from '../shared/bridge-contract.ts'
import { prepareStText } from './st-template.ts'
import { isReservedInterpolationName } from '../../engine/interpolate.mjs'

export const ST_CONVERTER_VERSION = 'st-to-native-rules/6'

const REPORT_ENTRY_LIMIT = 500
const REPORT_DIAGNOSTIC_LIMIT = 200

const ST_PRE_STEP_ROLE = 'user'
const ST_ROLE_DOWNGRADE_CODE = 'assistant-role-downgrade'

const SYSTEM_SECTION_SLOT = 100

const ST_WEB_TOOLS = ['web_search', 'web_fetch'] as const


export type MergeIdMap = Map<number, Map<number, string>>

export function mergeStModulesWithReport(specs: ModuleSpec[]): { spec: ModuleSpec; idMap: MergeIdMap } {
  const rules: RuleDefinition[] = []
  const seen = new Set<string>()
  const idMap: MergeIdMap = new Map()
  const variables: Record<string, string> = {}
  const mergeVariables = (values: Record<string, string> = {}): void => {
    for (const [key, value] of Object.entries(values)) {
      if (Object.hasOwn(variables, key) && variables[key] !== value) throw new TypeError(`模块变量 ${key} 存在不同值，请先显式改名再合并`)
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
        return next
      }))
    }
    idMap.set(sourceIndex, perSource)
  }
  const params: Record<string, unknown> = {}
  const layerSettings: NonNullable<ModuleSpec['layerSettings']> = {}
  for (const spec of specs) {
    readModuleLayerSettings(spec)
    Object.assign(params, spec.params ?? {})
    for (const [layer, fields] of Object.entries(spec.layerSettings ?? {})) layerSettings[layer] = { ...layerSettings[layer], ...fields }
  }
  const warnings = [...new Set(specs.flatMap(spec => Array.isArray(spec.meta?.stWarnings) ? spec.meta.stWarnings.filter((value): value is string => typeof value === 'string') : []))]
  const modules: string[] = []
  for (const spec of specs) {
    for (const name of spec.modules ?? []) {
      if (!modules.includes(name)) modules.push(name)
    }
  }
  const managementModules = [
    'module-import-tools',
    ...(ruleInjections(rules).some(({ config }) => config.strategy === 'context-activation') ? ['module-rule-tools', 'module-file-tools'] : []),
    'module-variable-tools',
    'tool-config-engine',
  ]
  for (const name of managementModules) if (!modules.includes(name)) modules.push(name)
  const moduleConfigs: Record<string, Record<string, unknown>> = {}
  for (const spec of specs) {
    for (const [key, value] of Object.entries(spec.moduleConfigs ?? {})) {
      moduleConfigs[key] = { ...moduleConfigs[key], ...value }
    }
  }
  const stripSuffix = (name: string): string => name.replace(/（SillyTavern 转换）$/, '')
  const spec: ModuleSpec = {
    id: specs.length > 1 ? specs.map((item) => item.id).join('-') : specs[0]!.id,
    name: specs.map((item) => stripSuffix(item.name)).join(' × ') + '（SillyTavern 合并）',
    version: '1.0.0',
    engineCompat: '>=0.4.2',
    meta: { source: 'sillytavern', ...(warnings.length > 0 ? { stWarnings: warnings } : {}) },
    ...(Object.keys(params).length > 0 ? { params } : {}),
    ...(Object.keys(layerSettings).length > 0 ? { layerSettings } : {}),
    ...(Object.keys(variables).length > 0 ? { variables } : {}),
    modules,
    moduleConfigs,
    configOrder: Object.fromEntries(rules.map((rule, index) => [String(rule.id), index * 10])),
    rules,
  }
  return { spec, idMap }
}

export function mergeStModules(specs: ModuleSpec[]): ModuleSpec {
  return mergeStModulesWithReport(specs).spec
}

export interface StConversionOptions {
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
  const record = card !== null && typeof card === 'object' ? card as Record<string, unknown> : {}
  const resolved = resolveStOrder(record, options)
  if (resolved.error !== undefined) return { needsSelection: false, error: resolved.error }
  if (resolved.needsSelection !== undefined) return { needsSelection: true, candidates: resolved.needsSelection }
  return { needsSelection: false }
}

export function convertStToModule(card: unknown, baseName: string, options: StConversionOptions = {}): ModuleSpec {
  return convertStToModuleWithReport(card, baseName, options).spec
}

export function convertStToModuleWithReport(
  card: unknown,
  baseName: string,
  options: StConversionOptions = {},
): { spec: ModuleSpec; report: StConversionReport } {
  const record = card !== null && typeof card === 'object' ? card as Record<string, unknown> : {}
  const prompts = Array.isArray(record.prompts)
    ? (record.prompts as Array<Record<string, unknown>>).filter((item) => item !== null && typeof item === 'object')
    : []
  // prompt_order（per-character 顺序 + 禁用标记）：ST 中 RELATIVE 注入的排列顺序
  // 完全由 prompt_order 数组顺序决定（injection_order 只对 in-chat 注入有效）。
  const orderIndex = new Map<string, number>()
  const orderEnabled = new Map<string, boolean>()
  const orderGroups: StConversionReport['orderGroups'] = []
  let ordered = false
  {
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
  }
  const configs: Array<Record<string, unknown>> = []
  const stSequences = new Map<string, number>()
  const webRules: RuleDefinition[] = []
  const worldBookSources = new Map<string, string>()
  const droppedMarkers: string[] = []
  const diagnostics: StConversionDiagnostic[] = []
  const reportEntries: StConversionEntryReport[] = []
  const diagnosticKeys = new Set<string>()
  const warnings = new Set<string>()
  const classifications = { equivalent: 0, degraded: 0, unsupported: 0, excluded: 0 }
  let needsReview = 0
  let reportTruncated = false
  let sourceInputs = 0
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
    for (const key of Object.keys(entry) as Array<keyof StConversionEntryReport>) if (entry[key] === undefined) delete entry[key]
    classifications[entry.classification] += 1
    if (reportEntries.length >= REPORT_ENTRY_LIMIT) { reportTruncated = true; return }
    let targetIndex: number | undefined
    if (entry.targetId !== undefined) {
      for (let index = configs.length - 1; index >= 0; index--) {
        if (configs[index]?.id === entry.targetId) { targetIndex = index; break }
      }
    }
    reportEntries.push(targetIndex === undefined ? entry : { ...entry, targetIndex })
  }
  const noteInfo = (code: string, message: string, extra: { entryId?: string; field?: string } = {}): void => {
    note(code, message, extra, 'info')
  }
  let systemSectionCount = 0
  const body = (record.data !== null && typeof record.data === 'object' ? record.data as Record<string, unknown> : record) as Record<string, unknown>
  const extensions = body.extensions !== null && typeof body.extensions === 'object'
    ? body.extensions as Record<string, unknown>
    : undefined
  if (extensions && Object.keys(extensions).some(key => /helper|script|regex|tavern/i.test(key))) {
    note('st-extension-scripts', 'ST 扩展脚本与正则不执行，依赖它们的界面或状态更新需要单独适配', { field: 'extensions' })
  }
  const bodyText = (key: string): string => typeof body[key] === 'string' ? (body[key] as string).trim() : ''
  const cardName = (typeof record.name === 'string' && record.name.trim().length > 0 ? record.name.trim()
    : typeof body.name === 'string' && body.name.trim().length > 0 ? (body.name as string).trim() : '')
  const variables: Record<string, string> = {}
  if (cardName && (body.description !== undefined || body.first_mes !== undefined || body.character_book !== undefined)) {
    variables.char = cardName
  }
  const clean = (text: string): string => prepareStText(text, cardName)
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
    sourceInputs += 1
    configs.push({ id: 'character-definition', name: '角色设定', strategy: 'static', order: -30, text: characterDefinitionClean, layer: 'system-section', mergeMode: 'merged' })
    recordEntry({ sourceId: 'description/personality/scenario', sourceIndex: 0, targetId: 'character-definition',
      layer: 'system-section', order: -30, classification: 'equivalent', codes: [] })
    systemSectionCount += 1
  }
  const systemPrompt = bodyText('system_prompt')
  const systemPromptClean = clean(systemPrompt)
  if (systemPromptClean.length > 0) {
    sourceInputs += 1
    configs.push({ id: 'system-prompt', name: '系统提示', strategy: 'static', order: -20, text: systemPromptClean, layer: 'system-section', mergeMode: 'merged' })
    recordEntry({ sourceId: 'system_prompt', sourceIndex: 0, targetId: 'system-prompt',
      layer: 'system-section', order: -20, classification: 'equivalent', codes: [] })
    systemSectionCount += 1
  }
  const postHistory = bodyText('post_history_instructions')
  const postHistoryClean = clean(postHistory)
  if (postHistoryClean.length > 0) {
    sourceInputs += 1
    configs.push({ id: 'post-history-instructions', name: '后续指令', strategy: 'static', order: -10, text: postHistoryClean, layer: 'system-section', mergeMode: 'merged' })
    noteInfo('st-post-history', 'ST post_history_instructions 放入 system-section，不等于历史后覆盖', { entryId: 'post-history-instructions', field: 'post_history_instructions' })
    recordEntry({ sourceId: 'post_history_instructions', sourceIndex: 0, targetId: 'post-history-instructions',
      layer: 'system-section', order: -10, classification: 'degraded', codes: ['post-history-position'] })
    systemSectionCount += 1
  }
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
        sourceInputs += 1
        const entryIndex = ++index
        const targetId = `dialogue-example-${entryIndex}`
        const order = -60 + entryIndex / 1000
        const downgraded = part.role === 'assistant'
        exampleDowngraded ||= downgraded
        configs.push({ id: targetId, name: `示例对话 ${entryIndex}`, strategy: 'static', text,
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
  const book = body.character_book ?? (body.entries !== undefined ? body : undefined)
  if (book !== null && typeof book === 'object' && !Array.isArray(book)) {
    const rawEntries = (book as Record<string, unknown>).entries
    const entryList = Array.isArray(rawEntries)
      ? rawEntries as Array<Record<string, unknown>>
      : rawEntries !== null && typeof rawEntries === 'object'
        ? Object.values(rawEntries as Record<string, unknown>)
          .filter((e): e is Record<string, unknown> => e !== null && typeof e === 'object' && !Array.isArray(e))
        : []
    for (const [index, entry] of entryList.entries()) {
      if (entry === null || typeof entry !== 'object') continue
      const content = clean(typeof entry.content === 'string' ? entry.content : '')
      sourceInputs += 1
      const sourceId = String(entry.id ?? entry.uid ?? index)
      if (content.length === 0) {
        recordEntry({ sourceId, sourceIndex: index, classification: 'excluded', codes: ['empty-content'] })
        continue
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
      const ext = entry.extensions !== null && typeof entry.extensions === 'object' && !Array.isArray(entry.extensions)
        ? entry.extensions as Record<string, unknown> : {}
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
        scanDepth: option('scan_depth', 'scanDepth') ?? (book as Record<string, unknown>).scan_depth ?? 2,
      }
      const original: Record<string, unknown> = { ...entry, position, depth: option('depth') ?? 4, role: option('role') ?? 0,
        ...((book as Record<string, unknown>).recursive_scanning === undefined ? {} : { recursive_scanning: (book as Record<string, unknown>).recursive_scanning }) }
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
      const sourceRole = original.role
      const rawFilter = entry.characterFilter
      const filterSource = rawFilter !== null && typeof rawFilter === 'object' && !Array.isArray(rawFilter)
        ? rawFilter as Record<string, unknown> : undefined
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
        note('st-worldbook-character-filter', 'ST 角色/标签过滤在本项目不受支持：该条目会对所有角色生效', { entryId: sourceId, field: 'characterFilter' })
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
        const onlyAutomation = keys.length === 0 && secondaryKeys.length === 0 && constant !== true
        note('st-worldbook-automation', onlyAutomation
          ? '该条目依赖 STscript 自动化触发，本项目不执行自动化；它没有主键也非常驻，因此不会自动注入'
          : '该条目依赖 STscript 自动化触发，本项目不执行自动化', { entryId: sourceId, field: 'automationId' })
      }
      if (enabled === false || unsupportedControl) entryCodes.push('disabled')
      const logic = option('selectiveLogic', 'selective_logic') ?? 0
      if (typeof logic !== 'number' || !Number.isInteger(logic) || logic < 0 || logic > 3) throw new TypeError(`ST entry ${sourceId}: invalid selectiveLogic`)
      const worldConfig = {
        id: `lore-${sourceId}`, name: comment, enabled: enabled && !unsupportedControl,
        strategy: 'context-activation', layer: 'pre-step', order: stOrder, text: content,
        params: { constant, keys, secondaryKeys, wordBoundary: 'ascii-token',
          selectiveLogic: ['AND_ANY', 'NOT_ALL', 'NOT_ANY', 'AND_ALL'][logic],
          ...(option('case_sensitive', 'caseSensitive') === true ? { caseSensitive: true } : {}),
          ...(option('match_whole_words', 'matchWholeWords') === true ? { wholeWords: true } : {}),
          activation, source: { format: 'sillytavern', id: sourceId, original },
        },
      }
      configs.push({ ...worldConfig, role: ST_PRE_STEP_ROLE,
        position: position === 4 ? 'after-all' : 'before-all',
        params: worldConfig.params })
      worldBookSources.set(String(worldConfig.id), sourceId)
      recordEntry({ sourceId, sourceIndex: index, targetId: `lore-${sourceId}`,
        layer: 'pre-step', order: stOrder, role: ST_PRE_STEP_ROLE,
        position: position === 4 ? 'after-all' : 'before-all',
        classification: entryCodes.includes('unsupported-controls') ? 'unsupported'
          : entryCodes.some((code) => code !== 'disabled') ? 'degraded' : 'equivalent',
        codes: entryCodes })
    }
  }
  const depthPromptRaw = extensions?.depth_prompt
  const depthPromptSource = depthPromptRaw !== null && typeof depthPromptRaw === 'object' && !Array.isArray(depthPromptRaw)
    ? depthPromptRaw as Record<string, unknown> : undefined
  const depthPromptText = typeof depthPromptSource?.prompt === 'string' ? clean(depthPromptSource.prompt) : ''
  if (depthPromptText.length > 0) {
    variables.depth_prompt = depthPromptText
    sourceInputs += 1
    const order = -50
    configs.push({
      id: 'st-depth-prompt', name: '角色深度提示词', strategy: 'static', enabled: false, order,
      text: depthPromptText, layer: 'pre-step', mergeMode: 'merged', role: ST_PRE_STEP_ROLE,
      position: 'before-all', dedupe: 'none',
      params: { source: { format: 'sillytavern', id: 'extensions.depth_prompt', original: { field: 'extensions.depth_prompt', depth: depthPromptSource?.depth ?? 4, role: depthPromptSource?.role ?? 0 } } },
    })
    recordEntry({ sourceId: 'extensions.depth_prompt', sourceIndex: 0, targetId: 'st-depth-prompt',
      layer: 'pre-step', order, role: ST_PRE_STEP_ROLE, position: 'before-all',
      classification: 'degraded', codes: ['depth-prompt-group-only'] })
    noteInfo('st-depth-prompt', 'ST 角色深度提示词只在群聊自动注入：本项目保留为默认禁用的 pre-step 配置，可由用户手动启用', { entryId: 'st-depth-prompt', field: 'extensions.depth_prompt' })
  }
  const firstMes = clean(bodyText('first_mes'))
  if (firstMes.length > 0) {
    sourceInputs += 1
    configs.push({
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
    sourceInputs += 1
    const targetId = `first-mes-${index + 2}`
    const order = -40 + index + 1
    configs.push({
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

  for (const [index, prompt] of prompts.entries()) {
    const rawId = typeof prompt.identifier === 'string' ? prompt.identifier : ''
    const sourceId = rawId.length > 0 ? rawId : `prompt-${index + 1}`
    sourceInputs += 1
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
    const role = preStep ? ST_PRE_STEP_ROLE : 'system'
    const roleDowngraded = preStep && stRole !== 'user'
    const systemPromptFlag = prompt.system_prompt === true
    stSequences.set(id, ((rawId.length > 0 ? orderIndex.get(rawId) : undefined) ?? (ordered ? orderIndex.size + index : index)) * 10)
    const base = {
      id,
      name: typeof prompt.name === 'string' && prompt.name.length > 0 ? prompt.name : id,
      enabled: (ordered ? orderEnabled.get(rawId) === true : prompt.enabled !== false)
        && !(Array.isArray(prompt.injection_trigger) && prompt.injection_trigger.length > 0),
      strategy: 'static',
      ...(preStep ? {} : { order: SYSTEM_SECTION_SLOT }),
      text: content,
      params: { source: { format: 'sillytavern', id: sourceId, original: {
        position: prompt.injection_position ?? 0, depth: prompt.injection_depth ?? 4,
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
    if (prompt.injection_position === 1) {
      codes.push('depth-collapsed')
      note('st-prompt-depth', 'ST prompt 深度注入暂按 DSH 插入点降级，原 position/depth/order/role 保留在 source.original', { entryId: sourceId, field: 'injection_position' })
    }
    if (Array.isArray(prompt.injection_trigger) && prompt.injection_trigger.length > 0) {
      codes.push('generation-trigger')
      note('st-prompt-triggers', 'ST prompt 的生成类型触发条件不受支持：已禁用该规则，原值保留在 source.original.triggers', { entryId: sourceId, field: 'injection_trigger' })
    }
    if (base.enabled === false) codes.push(ordered && orderIndex.get(rawId) === undefined ? 'not-in-order-group' : 'disabled')
    if (!preStep) {
      configs.push({ ...base, layer: 'system-section', mergeMode: 'merged' })
      systemSectionCount += 1
    } else {
      configs.push({
        ...base,
        layer: 'pre-step',
        mergeMode: 'merged',
        role,
        position: prompt.injection_position === 0 ? 'before-all' : 'after-user',
        dedupe: 'none',
      })
    }
    recordEntry({ sourceId, sourceIndex: index, targetId: id,
      layer: preStep ? 'pre-step' : 'system-section', order: base.order,
      role: preStep ? role : undefined,
      position: preStep ? (prompt.injection_position === 0 ? 'before-all' : 'after-user') : undefined,
      classification: codes.includes('depth-collapsed') || codes.includes('generation-trigger') || roleDowngraded ? 'degraded' : 'equivalent',
      codes })
  }

  const modules = ['rule-engine', 'module-import-tools']
  if (configs.some((config) => config.strategy === 'context-activation')) modules.push('module-rule-tools', 'module-file-tools')
  modules.push('module-variable-tools', 'tool-config-engine')
  const moduleConfigs: Record<string, Record<string, unknown>> = {}
  if (record.enable_web_search === true) {
    noteInfo('st-web-search-preset-provided', 'enable_web_search: true —— web 工具行已从模块库退役，本插件不再组装；请确认会话预设装配了 web 工具', { field: 'enable_web_search' })
  } else if (record.enable_web_search === false) {
    webRules.push(
      { id: 'st-web-visibility', then: [{ id: 'st-web-visibility', kind: 'tool-visibility', deny: [...ST_WEB_TOOLS] }] },
    )
  }

  const moduleId = stModuleId(baseName)
  for (const config of configs) {
    if (config.layer !== 'pre-step' || config.role === ST_PRE_STEP_ROLE) continue
    const requested = config.role
    config.role = ST_PRE_STEP_ROLE
    noteInfo('st-pre-step-role-fallback', `DSH pre-step 只接受 user 角色：${String(config.id)} 声明的 ${JSON.stringify(requested)} 已降级为 user`, { entryId: String(config.id), field: 'role' })
  }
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
  const KEY_MACRO_MESSAGE = '世界书触发键含未解析的 ST 宏：已登记为空占位，在「模板变量」中赋值后该键才会命中'
  for (const config of configs) {
    const params = config.params as Record<string, unknown> | undefined
    config.params = { ...params, source: params?.source ?? { format: 'sillytavern', id: String(config.id), original: {} }, templateEvaluation: true }
    const configRecord = config as { params?: { text?: unknown; keys?: unknown; secondaryKeys?: unknown } }
    const texts = [
      ...(typeof config.text === 'string' && config.text.length > 0 ? [config.text] : []),
      ...(Array.isArray(config.texts) ? config.texts : []),
      ...(typeof configRecord.params?.text === 'string' ? [configRecord.params.text] : []),
    ]
    for (const raw of texts) registerMacros(raw)
    if (config.strategy === 'context-activation') {
      const entryId = worldBookSources.get(String(config.id))
      for (const [field, value] of [['keys', configRecord.params?.keys], ['secondaryKeys', configRecord.params?.secondaryKeys]] as const) {
        const missing = (Array.isArray(value) ? value : []).flatMap((key) => registerMacros(key))
        if (missing.length > 0 && entryId !== undefined) note('st-key-macro', KEY_MACRO_MESSAGE, { entryId, field })
      }
    }
  }
  const stWarnings = [...warnings]
  const report: StConversionReport = {
    converter: ST_CONVERTER_VERSION,
    sourceName: baseName,
    orderGroups,
    entries: reportEntries,
    diagnostics,
    summary: {
      inputs: sourceInputs,
      converted: configs.length,
      disabled: configs.filter((config) => config.enabled === false).length,
      excluded: classifications.excluded,
      unsupported: classifications.unsupported,
      degraded: classifications.degraded,
      needsReview,
    },
    ...(reportTruncated ? { truncated: true } : {}),
  }
  const sequenceIntent = (config: Record<string, unknown>): number => {
    const st = stSequences.get(String(config.id))
    if (st !== undefined) return st
    return typeof config.order === 'number' ? config.order : 0
  }
  const configOrder = Object.fromEntries(
    [...configs].sort((left, right) => sequenceIntent(left) - sequenceIntent(right))
      .map((config, index) => [String(config.id), index * 10]),
  )
  const rules: RuleDefinition[] = [
    ...configs.map(config => promptConfigToRule(config as unknown as PromptConfigSpec)), ...webRules,
  ]
  if (systemSectionCount > 0) {
    let id = 'st-persona'
    for (let suffix = 2; rules.some(rule => rule.id === id); suffix++) id = `st-persona-${suffix}`
    rules.push({ id, then: [{ id: 'persona', kind: 'persona', prefix: '', complete: false }] })
  }
  compileRules(rules)
  const spec: ModuleSpec = {
    id: moduleId,
    name: `${cardName || baseName}（SillyTavern 转换）`,
    version: '1.0.0',
    engineCompat: '>=0.4.2',
    meta: {
      source: 'sillytavern',
      ...(stWarnings.length > 0 ? { stWarnings } : {}),
      ...(droppedMarkers.length > 0 ? { stDroppedMarkers: droppedMarkers } : {}),
    },
    ...(Object.keys(variables).length > 0 ? { variables } : {}),
    modules: [...new Set(modules.map(name => name === 'prompt-config-engine' || name === 'declared-triggers' ? 'rule-engine' : name))],
    moduleConfigs,
    configOrder,
    rules,
  }
  return { spec, report }
}

export interface MergeReportSource {
  sourceName: string
  idMap?: Map<number, string>
}

export function mergeStConversionReports(
  reports: StConversionReport[],
  sources: MergeReportSource[] = [],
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
  const diagnostics = reports.flatMap((report, sourceIndex) => report.diagnostics.map((item) => {
    if (item.entryId === undefined) return item
    const entry = report.entries.find((candidate) => candidate.sourceId === item.entryId)
    const finalId = entry === undefined ? undefined : finalIdOf(sourceIndex, entry)
    return finalId === undefined ? item : { ...item, targetId: finalId }
  })).slice(0, REPORT_DIAGNOSTIC_LIMIT)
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
      needsReview: total((summary) => summary.needsReview),
    },
    ...(reports.some((report) => report.truncated === true)
      || reports.flatMap((report) => report.entries).length > entries.length
      || reports.flatMap((report) => report.diagnostics).length > diagnostics.length ? { truncated: true } : {}),
  }
}

export function stModuleId(baseName: string): string {
  const slug = baseName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return slug || `st-${createHash('sha1').update(baseName).digest('hex').slice(0, 6)}`
}
