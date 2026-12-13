import { byLegacy, capabilityDefinition, parseCapabilities, type CapabilityDeclaration } from '../shared/capabilities/catalog.ts'
import { enabledRowIds, MODULE_TOOL_CAPABILITIES, OFFICIAL_RECIPE_ROWS, type ModuleFacts } from '../shared/capabilities/module-configuration.ts'
import { LEGACY_PARAMETER_NAMES } from '../shared/capabilities/setting-definitions.ts'
import { actionAudiences, compileRulePlan, type CompiledRuleAction, type RulePlan } from '../../engine/rule-spec.mjs'
import { rulePromptConfigOptions } from './module-slices.ts'
import { record } from './module-write.ts'
import { modelRequestRules } from './prompt-configs.ts'
import type { ModuleSpec } from './module-spec.ts'

const mentionsSkill = (text: unknown) => typeof text === 'string' && /\bskill_(?:search|load)\b/.test(text)
const skillTool = (name: unknown) => name === 'skill_search' || name === 'skill_load'

function referencesSkills(action: CompiledRuleAction): boolean {
  if (action.kind === 'tool-visibility') {
    const deny = Array.isArray(action.deny) ? action.deny : []
    return Array.isArray(action.allow) && action.allow.some(name => skillTool(name) && !deny.includes(name))
  }
  if (action.kind === 'persona') return mentionsSkill(action.prefix) || mentionsSkill(action.suffix)
  if (action.kind === 'assembly' && record(action.target)) {
    const { toolDescriptions, skillDescriptions, sections, contexts } = action.target
    if (Array.isArray(toolDescriptions) && toolDescriptions.some(item => skillTool(item.name))) return true
    const sources = [toolDescriptions, skillDescriptions]
    if (record(sections)) sources.push(sections.add, sections.replace, sections.append)
    if (record(contexts)) sources.push(contexts.add, contexts.replace)
    return sources.some(rows => Array.isArray(rows) && rows.some(item => mentionsSkill(item.text)))
  }
  if (action.kind === 'pre-step-filter') return mentionsSkill(action.instructionHint)
  if (action.kind === 'instruction-policy') return mentionsSkill(action.intro)
  if (action.kind === 'tool-gate') return action.decision === 'deny' && mentionsSkill(action.reason)
  if (action.kind === 'tool-result') {
    if (action.action === 'edit-text') return Array.isArray(action.edits) && action.edits.some(edit => mentionsSkill(edit.text))
    return (action.action === 'replace' || action.action === 'block') && mentionsSkill(action.text)
  }
  if (action.kind === 'stream-output') return action.mode === 'replace' && mentionsSkill(action.text)
  if (['append-context', 'request-retry', 'inbox-prepend'].includes(action.kind)) return mentionsSkill(action.text)
  const config = action.compiledConfig
  if (!config || config.enabled === false) return false
  const texts = Array.isArray(config.texts) ? config.texts : []
  if (config.strategy !== 'placeholder') return texts.some(mentionsSkill)
  const params = record(config.params) ? config.params : {}
  if (config.fill === 'instruction-hint') {
    const override = typeof params.text === 'string' ? params.text.trim() : texts.join('\n').trim()
    if (texts.length && config.layer === 'pre-step') return texts.some(mentionsSkill)
    if (override) return mentionsSkill(override)
    if (typeof params.file === 'string' && params.file.trim()) return false
    const templates = [params.scope !== 'global' && params.projectTemplate, params.scope !== 'project' && params.globalTemplate]
    return templates.some(mentionsSkill) || (templates.some(value => typeof value === 'string' && value.trim()) && mentionsSkill(params.suffixTemplate))
  }
  if (!['skill-catalog', 'tool-catalog', 'env-facts'].includes(String(config.fill))) return false
  if (texts.length) return texts.some(mentionsSkill)
  if (typeof params.text !== 'string' || !params.text.trim()) return false
  return mentionsSkill(params.text) || (config.fill === 'skill-catalog' && params.emptyBehavior === 'text' && mentionsSkill(params.emptyText))
}

export function enabledRuleAudiences(spec: ModuleSpec) {
  const definitions = spec.capabilities?.filter(row => row.use === 'plugin.rules') ?? []
  const audiences = new Set<'main' | 'subagent'>(['main', 'subagent'])
  if (!definitions.length) {
    if (spec.capabilities !== undefined && !spec.modules?.some(id => typeof id === 'string' && id.trim() === 'rule-engine')) audiences.clear()
    return audiences
  }
  for (const audience of audiences) {
    const row = definitions.find(item => !item.audience || item.audience === audience)
    if (!row || row.mode === 'disable') audiences.delete(audience)
  }
  return audiences
}

export function userDeclarations(spec: ModuleSpec): CapabilityDeclaration[] {
  return parseCapabilities(spec.capabilities, spec.modules)
}

function addSkillDependency(spec: ModuleSpec, entries: CapabilityDeclaration[], plan: RulePlan) {
  if (spec.implicitSkillSearch === false || entries.some(row => row.use === 'plugin.skill-search')) return
  const allowed = enabledRuleAudiences(spec)
  const audiences = new Set<'main' | 'subagent'>()
  for (const rule of plan) {
    if (!rule.enabled) continue
    for (const action of rule.actions) {
      if (!referencesSkills(action)) continue
      const target = action.compiledConfig?.audience ?? action.audience
      for (const audience of actionAudiences(rule, action.id)) {
        if (allowed.has(audience) && (!target || target === audience)) audiences.add(audience)
      }
    }
  }
  if (audiences.size === 2) entries.push({ use: 'plugin.skill-search' })
  else for (const audience of audiences) entries.push({ use: 'plugin.skill-search', audience })
}

export function runtimeDeclarations(spec: ModuleSpec, facts: ModuleFacts, warnings: string[] | undefined, plan: RulePlan): CapabilityDeclaration[] {
  const entries = [...(facts.declarations ?? userDeclarations(spec))]
  const explicit = new Set(entries.map(row => row.use))
  for (const id of new Set([...(facts.disabledRows ?? []), ...enabledRowIds(facts)])) {
    if (OFFICIAL_RECIPE_ROWS.includes(id)) warnings?.push('模块 ' + spec.id + ' 声明了旧版官方组合 ' + id + '，沿用会话预设。如需补齐工具请显式声明 capabilities。')
    const definition = byLegacy.get(id)
    if (definition && !explicit.has(definition.use)) entries.push({ use: definition.use })
  }
  addSkillDependency(spec, entries, plan)
  if (!warnings) return entries
  for (const settings of Object.values(spec.layerSettings ?? {})) {
    for (const key of Object.keys(settings)) {
      const name = LEGACY_PARAMETER_NAMES.get(key)
      if (name) warnings.push(`模块 ${spec.id} 的参数 ${key} 已弃用，请使用 ${name}。`)
    }
  }
  return entries
}

export function editableDeclarations(spec: ModuleSpec, facts: ModuleFacts, params: Record<string, unknown>, dir: string) {
  const modules = facts.declaredModules ?? []
  const plan = spec.implicitSkillSearch === false || !spec.rules?.length || spec.capabilities?.some(row => row.use === 'plugin.skill-search')
    ? [] : compileRulePlan(spec.rules, { moduleId: spec.id, variables: spec.variables, configOrder: spec.configOrder,
      promptConfigOptions: rulePromptConfigOptions(dir) })
  const capabilities = runtimeDeclarations(spec, facts, undefined, plan).filter(row => {
    if (spec.capabilities?.some(entry => entry.use === row.use)) return true
    const id = capabilityDefinition(row.use).legacy
    return id && !modules.includes(id) && facts.effectiveConfigs?.[id]?.enabled !== false
  })
  if (spec.capabilities === undefined && !modules.includes('rule-engine') && modelRequestRules(params).length && !capabilities.some(row => row.use === 'plugin.rules')) {
    capabilities.push({ use: 'plugin.rules' })
  }
  return { modules, capabilities }
}

export function legacyToolRows(source: Record<string, unknown>, tools: unknown[]) {
  if (source.capabilities !== undefined || !tools.length) return
  if (!Array.isArray(source.modules)) throw new Error('当前预设缺少 modules 数组，不能自动装配工具模块')
  const rows = new Set([...source.modules, 'tool-config-engine'])
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object' || !('execute' in tool)) continue
    const action = tool.execute
    if (!action || typeof action !== 'object' || !('kind' in action) || action.kind !== 'delegate') continue
    if (!('tool' in action) || typeof action.tool !== 'string') continue
    const id = MODULE_TOOL_CAPABILITIES[action.tool]
    if (typeof id === 'string') rows.add(id)
  }
  return [...rows]
}
