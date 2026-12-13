import { readFileSync } from 'node:fs'
import { compileRulePlan, instantiateCompiledRules, type RuleAudience, type RulePlan } from '../../../engine/rule-spec.mjs'
import { assertDiscoveryRows } from '../../../engine/discovery.mjs'
import { resolveModuleDir } from '../../host/module-dirs.ts'
import { resolveModuleFacts, resolveModuleParams } from '../../host/module-params.ts'
import { loadModuleSpec, type ModuleSpec } from '../../host/module-spec.ts'
import { modelRequestRules } from '../../host/prompt-configs.ts'
import { restoreModuleRules, rulePromptConfigOptions } from '../../host/module-slices.ts'
import { readConfigOrder } from '../../host/module-config-order.ts'
import { capabilitiesForAudience, disabledCapability, isCapabilityDisabled, prepareCapabilities, selectCapabilities, type CapabilityRequest, type PreparedCapability } from './prepare-providers.ts'

export interface ModuleSelection {
  modules: CapabilityRequest[]
  ruleAudiences: Set<RuleAudience>
  ruleStates: ReadonlyMap<string, boolean>
}

export interface PreparedAssembly extends ModuleSelection {
  moduleId: string
  declaresRules: boolean
  directory: string
  variablesEnabled?: boolean
  plan: RulePlan
  rules: RulePlan
  modules: PreparedCapability[]
  services: Set<string>
  warnings: string[]
}

export class ModulePreparationError extends Error {
  readonly selection: ModuleSelection

  constructor(cause: unknown, selection: ModuleSelection) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.selection = selection
  }
}

export function requireServices(services: Set<string>, hasService: (name: string) => boolean): void {
  for (const name of services) if (!hasService(name)) throw new Error(`配装所需宿主能力不可用：${name}`)
}

function requiredServices(modules: PreparedCapability[], rules: RulePlan) {
  const services = new Set(modules.flatMap(module => module.services))
  if (rules.some(rule => rule.enabled && rule.executionScope !== 'process')) {
    for (const service of ['systemPrompt', 'tools', 'llm']) services.add(service)
  }
  return services
}

function enabledAudiences(spec: ModuleSpec): Set<RuleAudience> {
  const definitions = spec.capabilities?.filter(row => row.use === 'plugin.rules') ?? []
  const audiences = new Set<RuleAudience>(['main', 'subagent'])
  if (definitions.length === 0) {
    if (spec.capabilities !== undefined && !spec.modules?.some(id => id.trim() === 'rule-engine')) audiences.clear()
    return audiences
  }
  for (const audience of audiences) {
    const row = definitions.find(item => !item.audience || item.audience === audience)
    if (!row || row.mode === 'disable') audiences.delete(audience)
  }
  return audiences
}

export async function prepareDefinition(
  moduleRoot: string, moduleId: string, moduleDir: string, spec: ModuleSpec,
  dependOn?: (file: string) => void, previousPlan?: RulePlan,
): Promise<PreparedAssembly> {
  const params = resolveModuleParams(spec, {})
  const facts = resolveModuleFacts(spec, params, moduleDir, false, file => {
    dependOn?.(file)
    return readFileSync(file, 'utf8')
  })
  if (facts.effectiveModules === null) throw new Error(`模块 ${moduleId} 的模块声明无效，无法配装`)
  const declaredRules = spec.rules ?? []
  const warnings: string[] = []
  const generated = modelRequestRules(params, warnings).filter(rule => {
    const override = declaredRules.find(declared => declared.id === rule.id)
    if (!override) return true
    const state = override.enabled === false ? '已停用' : '已启用'
    warnings.push(`模块 ${moduleId} 的规则 ${rule.id}（${state}）与${rule.name}同名，该组参数未生成请求规则。请重命名显式规则以使用参数。`)
    return false
  })
  const ruleAudiences = enabledAudiences(spec)
  const definitions = [...declaredRules, ...generated]
  const ruleStates = new Map(definitions.map(rule => [rule.id, rule.enabled !== false]))
  const selection = selectCapabilities(spec, facts, warnings)
  try {
    if (spec.capabilities?.some(row => row.use === 'plugin.rules' && row.audience)
      && declaredRules.some(rule => rule.executionScope === 'process')) throw new TypeError('进程级规则不能限定 Agent 受众')
    const modules = await prepareCapabilities(selection, moduleRoot)
    const plan = compileRulePlan(definitions, {
      moduleId, ruleRevisions: spec.ruleRevisions, configOrder: readConfigOrder(spec.configOrder),
      variables: spec.variables, variablesEnabled: spec.variablesEnabled,
      contextActivationRecursive: spec.contextActivationRecursive,
      promptConfigOptions: rulePromptConfigOptions(moduleDir, dependOn),
    }, previousPlan)
    const rules = ruleAudiences.size ? plan : []
    assertDiscoveryRows(rules, facts.effectiveModules, moduleId)
    return { moduleId, directory: moduleDir, variablesEnabled: spec.variablesEnabled,
      declaresRules: spec.capabilities?.some(row => row.use === 'plugin.rules') === true,
      plan, rules, ruleAudiences, ruleStates, modules, services: requiredServices(modules, rules), warnings }
  } catch (error) {
    throw new ModulePreparationError(error, { modules: selection.requests, ruleAudiences, ruleStates })
  }
}

const DISABLED_TOOLS_RULE = '_disabled-tools'

function disabledToolPolicy(moduleId: string, modules: PreparedCapability[]): RulePlan {
  const denied = [...new Set(modules.filter(row => row.mode === 'disable').flatMap(row => row.tools))].sort()
  return denied.length ? compileRulePlan([{
    id: DISABLED_TOOLS_RULE, then: [{ id: 'deny', kind: 'tool-visibility', deny: denied }],
  }], { moduleId }) : []
}

export function forAudience(definition: PreparedAssembly, audience: RuleAudience, previous?: PreparedAssembly): PreparedAssembly {
  const modules = capabilitiesForAudience(definition.modules, audience)
  const selected = definition.ruleAudiences.has(audience) ? definition.plan : []
  const policy = disabledToolPolicy(definition.moduleId, modules)
  const rules = instantiateCompiledRules([...selected, ...policy], undefined, previous?.rules)
  return { ...definition, modules, rules, services: requiredServices(modules, rules) }
}

function restrictCustomTools(previous: PreparedCapability, next: CapabilityRequest): PreparedCapability {
  type Tool = { id: string; name: string; enabled?: boolean }
  const approvalKinds = (entry: CapabilityRequest) => Array.isArray(entry.config.requireApproval) ? entry.config.requireApproval as string[] : []
  const previousApproval = approvalKinds(previous)
  const requireApproval = [...new Set([...previousApproval, ...approvalKinds(next)])]
  const requested = new Map((next.config.tools as Tool[]).filter(tool => tool.enabled !== false).map(tool => [tool.id, tool.name]))
  const definitions = (previous.config.tools as Tool[]).filter(tool => tool.enabled !== false && requested.get(tool.id) === tool.name)
  if (definitions.length === previous.tools.length && requireApproval.every(kind => previousApproval.includes(kind))) return previous
  return { ...previous, tools: definitions.map(tool => tool.name), config: { ...previous.config, tools: definitions, requireApproval } }
}

function restrictRetrieval(previous: PreparedCapability, next: CapabilityRequest): PreparedCapability {
  const config = { ...previous.config }
  let changed = false
  for (const key of ['paths', 'sessions']) {
    const current = config[key], requested = next.config[key]
    if (!Array.isArray(current) || !current.length) continue
    const allowed = new Set(Array.isArray(requested) ? requested : [])
    const retained = current.filter(value => allowed.has(value))
    if (retained.length === current.length) continue
    config[key] = retained
    changed = true
  }
  if (config.synonymsFile !== undefined && config.synonymsFile !== next.config.synonymsFile) {
    delete config.synonymsFile
    changed = true
  }
  return changed ? { ...previous, config } : previous
}

export function restrictRecovery(previous: PreparedAssembly, requested: ModuleSelection, audience: RuleAudience): PreparedAssembly {
  const desired = new Map(capabilitiesForAudience(requested.modules, audience).map(row => [row.id, row]))
  const retained: PreparedCapability[] = []
  let changed = false
  for (const row of previous.modules) {
    const next = desired.get(row.id)
    if (isCapabilityDisabled(row)) {
      if (next?.mode === 'disable' && (row.mode !== 'disable' || next.tools.some(name => !row.tools.includes(name)))) {
        const tools = row.mode === 'disable' ? [...new Set([...row.tools, ...next.tools])] : next.tools
        retained.push(disabledCapability({ ...next, tools }))
        changed = true
      } else retained.push(row)
      desired.delete(row.id)
      continue
    }
    if (!next || isCapabilityDisabled(next) || (next.mode === 'inherit' && row.mode !== 'inherit')
      || (row.config.modelSelection === true && next.config.modelSelection !== true)) {
      changed = true
      continue
    }
    if (row.use === 'plugin.custom-tools' || row.use === 'plugin.retrieval') {
      const restricted = row.use === 'plugin.retrieval' ? restrictRetrieval(row, next) : restrictCustomTools(row, next)
      retained.push(restricted)
      if (restricted !== row) changed = true
    } else if (row.tools.some(tool => !next.tools.includes(tool))) changed = true
    else retained.push(row)
  }
  for (const entry of desired.values()) if (isCapabilityDisabled(entry)) {
    changed = true
    retained.push(disabledCapability(entry))
  }
  const ruleAudiences = new Set(previous.ruleAudiences)
  if (!requested.ruleAudiences.has(audience) && ruleAudiences.delete(audience)) changed = true
  const { ruleStates } = requested
  const replacingAll = ruleStates.size > 0 && previous.plan.every(rule => !ruleStates.has(rule.id))
  const withdrawn = (rule: RulePlan[number]) => rule.id !== DISABLED_TOOLS_RULE && rule.enabled && !replacingAll && !ruleStates.get(rule.id)
  if (!changed && !previous.rules.some(withdrawn)) return previous
  const existing = ruleAudiences.has(audience) ? previous.rules.filter(rule => rule.id !== DISABLED_TOOLS_RULE && !withdrawn(rule)) : []
  const rules = [...existing, ...instantiateCompiledRules(disabledToolPolicy(previous.moduleId, retained))]
  return { ...previous, modules: retained, rules, ruleAudiences, services: requiredServices(retained, rules) }
}

export async function prepareAssembly(
  moduleRoot: string, moduleId: string, hasService: (name: string) => boolean,
): Promise<PreparedAssembly> {
  const moduleDir = resolveModuleDir(moduleId, moduleRoot)
  restoreModuleRules(moduleDir)
  const item = await prepareDefinition(moduleRoot, moduleId, moduleDir, loadModuleSpec(moduleDir))
  requireServices(item.services, hasService)
  return { ...item, rules: instantiateCompiledRules(item.rules) }
}
