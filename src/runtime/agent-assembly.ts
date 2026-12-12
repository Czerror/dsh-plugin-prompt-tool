import { existsSync, lstatSync, readFileSync, statSync, unwatchFile, watchFile } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context, Fiber, Plugin } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session-data'
import SystemPrompt, { PERSONA_PREFIX_SECTION } from '@deepseek-ai/dsh-system-prompt'
import type { PromptSection } from '@deepseek-ai/dsh-system-prompt'
import { scopeChainOf, scopeOf, type ScopeKey } from '@deepseek-ai/dsh-scope'
import { MANIFEST_CHECK_SERVICE, SOUL_SELF_SERVICE } from '../../engine/service-names.mjs'
import { packageEngineDir, resolveModuleDir, userModulesDir } from '../host/module-dirs.ts'
import { resolveModuleFacts, resolveModuleParams } from '../host/module-params.ts'
import { loadModuleSpec, readModulesRevision, readRuntimeModuleSpec } from '../host/module-spec.ts'
import { createProcessHostControls } from '../../engine/host-control-process.mjs'
import type { ModuleSpec } from '../host/module-spec.ts'
import { modelRequestRules } from '../host/prompt-configs.ts'
import { pluginKind, pluginOwner } from '../../engine/source-kind.mjs'
import { assertModuleId } from '../host/module-install.ts'
import { RULES_DIR, RULES_SETTINGS_FILE } from '../host/paths.ts'
import { ModuleWriteError, withModuleLock } from '../host/module-write.ts'
import { readConfigOrder } from '../host/module-config-order.ts'
import { restoreModuleRules, rulePromptConfigOptions } from '../host/module-slices.ts'
import { compileCustomTool, validateCustomTools } from '../host/custom-tools.ts'
import { createRuleDiagnosticsLedger, emptyRuleDiagnostics, type RuleDiagnosticsSnapshot } from './rule-diagnostics.ts'
import { createTargetQueue } from '../shared/target-queue.ts'
import { createModuleVariableAdapter } from './module-variable-adapter.ts'
import type { SessionVariableOwner } from '../host/session-variables.ts'
import type {} from '../host/module-manifest-check.ts'
import { createModuleInitialization } from './module-initialization.ts'
import { createPublicationQueue } from './publication-queue.ts'
import type { PublicationFailure } from '../shared/publication.ts'
import type { PersonaCapture } from './persona-registration.ts'
import { MODULE_TOOL_CAPABILITIES, OFFICIAL_RECIPE_ROWS, enabledRowIds } from '../shared/engine-capabilities.ts'
import { enableTablePath, readStorageConfig, type StorageConfigSnapshot } from '../host/config-store.ts'
import { readLayerSettings } from '../host/module-layer-settings.ts'
import { createGenerationRecoveryState } from '../host/generation-recovery-state.ts'
import { installToolStepAssembly } from '../../engine/tool-step-assembly.mjs'
import { ensureProgramRoot } from '../../engine/tool-registry-root.mjs'

import { actionAudiences, compileRules, completeRuleSections, instantiateCompiledRules } from '../../engine/rule-spec.mjs'
import type { RuleAudience } from '../../engine/rule-spec.mjs'
import { isDelegated } from '../../engine/shared.mjs'
import { createRuleRuntime } from '../../engine/rule-runtime.mjs'
import { soulReminderOf, soulRuntimeValueOf } from './soul-runtime.ts'
import { identityOf } from '../../engine/delivery.mjs'
import { loadStandingMountFor } from '../../engine/conditions/index.mjs'
import { toolServiceName } from '../../engine/service-names.mjs'
import { assertDiscoveryRows } from '../../engine/discovery.mjs'

const MANAGED_FIELDS = ['configsDir', 'strategyDir', 'policyFile', 'rulesFile'] as const

const PRIVATE_SERVICES: Record<string, string> = Object.fromEntries(Object.values(MODULE_TOOL_CAPABILITIES).map(id => [id, toolServiceName(id)]))

export interface AgentAssemblyRuntime {
  settled(): Promise<void>
  moduleWarnings(): string[]
  moduleIds(sessionId: string): readonly string[]
  ruleDiagnostics(): RuleDiagnosticsSnapshot
  refresh(moduleId?: string, expectedGeneration?: string): Promise<void>
  schedule(moduleId?: string): void
  adoptAtNextRequest(moduleId: string, generation: string): boolean
  publicationFailures(): PublicationFailure[]
  moduleGenerations(moduleId: string): Array<{ agentId: string; generation?: string }>
  dispose(): Promise<void>
}

export interface AgentAssemblyOptions {
  sessionVariables?: () => SessionVariableOwner | undefined
  moduleRoot: string
  enabledModules: (source?: StorageConfigSnapshot['source']) => readonly string[]
  personaCapture?: PersonaCapture
  warn?: (message: string) => void
}

function absolutizeManagedFields(
  config: Record<string, unknown>, moduleDir: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...config }
  for (const field of MANAGED_FIELDS) {
    const value = out[field]
    if (typeof value !== 'string' || value.length === 0) continue
    if (value.startsWith('file:')) continue
    const base = value.startsWith('../') && !value.startsWith(`../${basename(moduleDir)}/`)
      ? join(moduleDir, '.engine') : moduleDir
    out[field] = pathToFileURL(resolve(base, value)).href
  }
  return out
}

function engineModuleFile(engineDir: string, id: string): string | undefined {
  const file = join(engineDir, `${id}.mjs`)
  return existsSync(file) ? file : undefined
}

export interface PreparedAssembly {
  rules: ReturnType<typeof compileRules>
  modules: Array<{ id: string; apply: (ctx: Context, config: Record<string, unknown>, options?: { agent: Agent; sourceModuleId: string; sourceModuleDir: string; recoveryState: ReturnType<typeof createGenerationRecoveryState> }) => unknown; config: Record<string, unknown> }>
  services: Set<string>
  moduleId: string
  variablesEnabled?: boolean
  warnings: string[]
}

export async function prepareAssembly(
  moduleRoot: string, moduleId: string, hasService: (name: string) => boolean,
): Promise<PreparedAssembly> {
  const moduleDir = resolveModuleDir(moduleId, moduleRoot)
  restoreModuleRules(moduleDir)
  return prepareDefinition(moduleRoot, moduleId, moduleDir, loadModuleSpec(moduleDir), hasService)
}

async function prepareDefinition(
  moduleRoot: string, moduleId: string, moduleDir: string, spec: ModuleSpec,
  hasService?: (name: string) => boolean,
  dependOn?: (file: string) => void,
): Promise<PreparedAssembly> {
  if (spec.customTools !== undefined && !Array.isArray(spec.customTools)) throw new TypeError('customTools must be an array')
  const toolErrors = validateCustomTools(spec.customTools ?? [])
  if (toolErrors.length > 0) throw new Error(`invalid customTools: ${toolErrors.join('; ')}`)
  const facts = resolveModuleFacts(spec, moduleDir, false, file => {
    dependOn?.(file)
    return readFileSync(file, 'utf8')
  })
  if (facts.effectiveModules === null) throw new Error(`模块 ${moduleId} 的模块声明无效，无法配装`)
  const configsByModule = facts.effectiveConfigs ?? {}
  const ruleConfig = absolutizeManagedFields(configsByModule['rule-engine'] ?? {}, moduleDir)
  const declaredRules = spec.rules ?? []
  const warnings: string[] = []
  const syntheticRules = modelRequestRules(resolveModuleParams(spec, {})).filter(rule => {
    const override = declaredRules.find(declared => declared.id === rule.id)
    if (!override) return true
    const state = override.enabled === false ? '已停用' : '已启用'
    warnings.push(`模块 ${moduleId} 的规则 ${rule.id}（${state}）与${rule.name}同名，该组参数未生成请求规则。请重命名显式规则以使用参数。`)
    return false
  })
  const promptConfigOptions = rulePromptConfigOptions(moduleDir, ruleConfig.strategyDir, dependOn)
  const runtimePromptConfigOptions = dependOn === undefined ? promptConfigOptions : rulePromptConfigOptions(moduleDir, ruleConfig.strategyDir)
  const rules = compileRules([...declaredRules, ...syntheticRules], {
    moduleId,
    ruleRevisions: spec.ruleRevisions,
    configOrder: readConfigOrder(spec.configOrder),
    variables: spec.variables, variablesEnabled: spec.variablesEnabled,
    contextActivationRecursive: spec.contextActivationRecursive,
    promptConfigOptions,
  })
  for (const rule of rules) rule.promptConfigOptions = runtimePromptConfigOptions
  assertDiscoveryRows(rules, facts.effectiveModules, moduleId)
  const engineDir = packageEngineDir()
  const services = new Set<string>()
  const modules: PreparedAssembly['modules'] = []
  const warnOfficial = (id: string): void => {
    if (OFFICIAL_RECIPE_ROWS.includes(id)) warnings.push(`模块 ${moduleId} 声明官方 recipe 行 ${id}；该行只能由会话原有预设提供，本插件不挂载官方包`)
  }
  const disabledRows = new Set(facts.disabledRows ?? [])
  for (const id of disabledRows) warnOfficial(id)
  for (const id of enabledRowIds(facts)) {
    if (id === 'rule-engine') continue
    if (id === 'prompt-config-engine' || id === 'declared-triggers') continue
    const privateService = PRIVATE_SERVICES[id]
    if (privateService !== undefined) {
      if (hasService?.(privateService) === false) throw new Error(`配装所需能力不可用：${privateService}`)
      services.add(privateService)
    }
    const file = engineModuleFile(engineDir, id)
    if (file === undefined) {
      warnOfficial(id)
      continue
    }
    const module = await import(pathToFileURL(file).href) as {
      apply?: PreparedAssembly['modules'][number]['apply']
      inject?: readonly string[]
    }
    if (typeof module.apply !== 'function') throw new Error(`引擎能力缺少 apply：${id}`)
    for (const dependency of module.inject ?? []) services.add(dependency)
    const config = absolutizeManagedFields(configsByModule[id] ?? {}, moduleDir)
    if (id === 'tool-config-engine') {
      config.tools = (spec.customTools ?? []).map(tool => compileCustomTool(tool as Record<string, unknown>))
      config.resourceRoot = pathToFileURL(moduleRoot + sep).href
      delete config.presetRoot
    }
    const contract = (module as { configContract?: { parse?: (value: unknown, name: string) => unknown } }).configContract
    contract?.parse?.(config, id)
    modules.push({ id, apply: module.apply, config })
  }
  if (rules.length > 0) {
    services.add('systemPrompt')
    services.add('tools')
    services.add('llm')
  }
  if (hasService !== undefined) requireServices(services, hasService)
  return { rules, modules, services, moduleId, variablesEnabled: spec.variablesEnabled, warnings }
}

function requireServices(services: Set<string>, hasService: (name: string) => boolean): void {
  for (const name of services) if (!hasService(name)) throw new Error(`配装所需宿主能力不可用：${name}`)
}

function fileStamp(file: string, read = lstatSync): string {
  const stat = read(file, { bigint: true, throwIfNoEntry: false })
  return stat === undefined ? '' : `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`
}

function dependencyStamp(file: string): string {
  return fileStamp(file, statSync)
}

function dependenciesCurrent(files: ReadonlyMap<string, string>, stamp = dependencyStamp): boolean {
  try {
    for (const [file, revision] of files) {
      if (stamp(file) !== revision) return false
    }
    return true
  } catch { return false }
}

const failureReason = (error: unknown): string => error instanceof Error ? error.message : String(error)

function ruleKeyOf(config: Record<string, unknown>): string {
  return `${String(config.ruleId)}\u0000${String(config.ruleActionIndex)}`
}

interface DuplicateIdentity { channel: 'plugin' | 'kind'; identity: string; suspectedCopy: boolean; moduleIds: string[] }

function completeSectionsOf(prepared: PreparedAssembly[], audience: RuleAudience): string[] {
  return prepared.flatMap(item => completeRuleSections(item.rules, audience).map((id: string) => `${item.moduleId}/${id}`))
}

function hasSectionAppend(rules: readonly unknown[], audience: RuleAudience): boolean {
  return rules.some((rule) => {
    const candidate = rule as {
      enabled?: boolean
      actions?: Array<{ id: string; kind?: string; target?: { sections?: { append?: unknown } } }>
    }
    if (candidate.enabled === false) return false
    return (candidate.actions ?? []).some(action => action.kind === 'assembly'
      && Array.isArray(action.target?.sections?.append) && action.target.sections.append.length > 0
      && actionAudiences(candidate, action.id).has(audience))
  })
}

function validateCrossModuleGroups(prepared: PreparedAssembly[]): void {
  const groups = new Map<string, Array<{ moduleId: string; rule: { id?: string; enabled?: boolean; exclusive?: boolean; groupScope?: string } }>>()
  for (const source of prepared) for (const rule of source.rules as Array<{ id?: string; group?: string; groupScope?: string; enabled?: boolean; exclusive?: boolean }>) {
    if (typeof rule.group !== 'string' || rule.group.trim().length === 0 || rule.groupScope !== 'cross-module') continue
    const members = groups.get(rule.group) ?? []
    members.push({ moduleId: source.moduleId, rule })
    groups.set(rule.group, members)
  }
  for (const [name, members] of groups) {
    if (!members.some(member => member.rule.exclusive === true)) continue
    const enabled = members.filter(member => member.rule.enabled !== false)
    if (enabled.length > 1) throw new Error(`跨模块互斥组 ${JSON.stringify(name)} 有多个生效规则：${enabled.map(member => `${member.moduleId}/${member.rule.id ?? ''}`).join('、')}`)
  }
}

function dedupeConfigsOf(prepared: PreparedAssembly[]): Array<{ moduleId: string; config: Record<string, unknown> }> {
  const found: Array<{ moduleId: string; config: Record<string, unknown> }> = []
  for (const item of prepared) {
    for (const rule of item.rules as Array<{ enabled?: boolean; actions?: Array<{ kind?: string; compiledConfig?: Record<string, unknown> }> }>) {
      if (rule.enabled === false) continue
      for (const action of rule.actions ?? []) {
        if (action.kind !== 'inject-text') continue
        const config = action.compiledConfig
        if (config === undefined || (config.dedupe !== 'session' && config.dedupe !== 'batch')) continue
        found.push({ moduleId: item.moduleId, config })
      }
    }
  }
  return found
}

function duplicateDedupeIdentities(prepared: PreparedAssembly[]): DuplicateIdentity[] {
  const declarations = dedupeConfigsOf(prepared).flatMap(({ moduleId, config }) => {
    const pluginIdentity = identityOf(config)
    const declaredKind = pluginOwner(config.sourceKind) !== String(config.id) ? config.sourceKind : undefined
    return [
      { key: pluginKind(pluginIdentity), channel: 'plugin' as const, identity: pluginIdentity, copyKey: ruleKeyOf(config), moduleId },
      ...(typeof declaredKind === 'string' && declaredKind.length > 0 ? [{ key: `kind:${declaredKind}`, channel: 'kind' as const, identity: declaredKind, copyKey: ruleKeyOf(config), moduleId }] : []),
    ]
  })
  const byKey = new Map<string, { channel: 'plugin' | 'kind'; identity: string; copyKeys: Set<string>; moduleIds: Set<string> }>()
  for (const { key, channel, identity, copyKey, moduleId } of declarations) {
    const entry = byKey.get(key) ?? { channel, identity, copyKeys: new Set<string>(), moduleIds: new Set<string>() }
    entry.copyKeys.add(copyKey)
    entry.moduleIds.add(moduleId)
    byKey.set(key, entry)
  }
  return [...byKey.values()].filter((entry) => entry.moduleIds.size > 1)
    .map((entry) => ({ channel: entry.channel, identity: entry.identity, suspectedCopy: entry.copyKeys.size === 1, moduleIds: [...entry.moduleIds].sort() }))
}

export function createAgentAssembly(ctx: Context, options: AgentAssemblyOptions): AgentAssemblyRuntime {
  const deferredRules = new Set<string>()
  let adoptingDeferred = false
  const variableStore = createModuleVariableAdapter(options.moduleRoot, {
    sessionVariables: options.sessionVariables,
    runtimeValue: (id, key, agent, signal) => soulRuntimeValueOf(ctx, id, key, agent, signal),
  })
  const manifestCheck = ctx.get(MANIFEST_CHECK_SERVICE)
  const recoveryState = createGenerationRecoveryState(join(dirname(options.moduleRoot), 'generation-recovery'))
  const ruleDiagnostics = createRuleDiagnosticsLedger()
  const processControls = createProcessHostControls(ctx, record => ruleDiagnostics.record(record))
  let processStamp: string | undefined
  let publicationDependencies: ReadonlyMap<string, string> = new Map()
  const processSources = new Map<string, PreparedAssembly>()
  const initialization = createModuleInitialization(ctx)
  const lastGood = new WeakMap<Agent, Map<string, PreparedAssembly>>()
  const sourceInputs = new WeakMap<PreparedAssembly, { dir: string; signature: string; generation: string; version: string; dependencies: ReadonlyMap<string, string> }>()
  const isBroken = (error: unknown): boolean => error instanceof ModuleWriteError && error.code === 'module-broken'
  const rejectedVersions = new WeakMap<Agent, Map<string, Map<string, string>>>()
  type Slot = { fiber: Fiber; owners: PreparedAssembly[]; ready: boolean; failed?: unknown; live: boolean; off(): void; signature?: string }
  type Mounted = {
    agent: Agent; scope: Context; fiber: { dispose(): Promise<void> | void }; rules: ReturnType<typeof createRuleRuntime>
    modules: Map<string, Slot>; shared: Map<string, Slot>
    prepared: PreparedAssembly[]; moduleIds: readonly string[]; stamp: string
    content: ReadonlyMap<string, string>
    dependencies: ReadonlyMap<string, string>
    live: boolean; committed: boolean; mutating: boolean
  }
  const mounts = new Map<string, Mounted>()
  const knownAgents = new Set<Agent>()
  const watched = new Map<string, () => void>()
  const disposed = new WeakSet<Agent>()
  let pending: Promise<void> = Promise.resolve()
  let isCurrentPublication: ((file: string) => boolean) | undefined
  const serialQueue = createTargetQueue()
  const agentQueues = new WeakMap<Agent, ReturnType<typeof createTargetQueue>>()
  const withAgent = <T>(agent: Agent, task: () => T | Promise<T>): Promise<T> => {
    let queue = agentQueues.get(agent)
    if (queue === undefined) { queue = createTargetQueue(); agentQueues.set(agent, queue) }
    return queue.run('assemble', task)
  }
  let active = true
  const warn = (error: unknown): void => {
    const message = `prompt-tool: 运行时配装失败：${failureReason(error)}`
    if (options.warn !== undefined) options.warn(message)
    else ctx.logger?.warn?.(message)
  }
  let personaPlugin: Plugin | undefined
  let personaKnowledge: Promise<void> | undefined
  const readPersonaKnowledge = (): Promise<void> => {
    personaKnowledge = personaKnowledge ?? Promise.resolve().then(async () => {
      const loader = ctx.get('loader') as { import(name: string): unknown | Promise<unknown>, unwrapExports(value: unknown): Plugin } | undefined
      if (loader === undefined) return
      const plugin = loader.unwrapExports(await loader.import('@deepseek-ai/dsh-persona'))
      if (!ctx.registry.resolve(plugin)) throw new Error('官方 Persona 导出无有效入口')
      personaPlugin = plugin
    }).catch((error: unknown) => { warn(error) })
    return personaKnowledge
  }
  const liveFiber = (fiber: Fiber): boolean => fiber.uid !== null && fiber.state === 2
  const officialAt = (scope: ScopeKey): Fiber | undefined => {
    const fibers = [...(personaPlugin ? ctx.registry.get(personaPlugin)?.fibers ?? [] : [])].filter(fiber => liveFiber(fiber) && scopeOf(fiber.ctx) === scope)
    if (fibers.length > 1) throw new Error('同作用域存在多个官方人设实例，拒绝猜测所有者')
    return fibers[0]
  }
  const volatileText = (fiber: Fiber, field: string): string => {
    const effective = (fiber as { effectiveConfig?: Record<string, unknown> }).effectiveConfig
    const value = effective?.[field] ?? (fiber.config as Record<string, unknown> | undefined)?.[field]
    if (value !== null && typeof value === 'object' && 'get' in value && typeof (value as { get?: unknown }).get === 'function') {
      return String((value as { get(): unknown }).get() ?? '')
    }
    return String(value ?? '')
  }
  const sectionFromConfig = (fiber: Fiber, name: string, root = false): PromptSection => {
    const prefix = name === PERSONA_PREFIX_SECTION
    const field = root ? prefix ? 'personaPrefix' : 'personaSuffix' : prefix ? 'prefix' : 'suffix'
    const prompt = fiber.ctx.get('systemPrompt')
    if (prompt === undefined) throw new Error('官方人设需要 systemPrompt 服务')
    return { name, text: root ? () => volatileText(fiber, field) : String(fiber.config?.[field] ?? ''), order: prompt.getSectionOrder(prefix ? 'DEPLOYMENT_PERSONA_PREFIX' : 'DEPLOYMENT_PERSONA_SUFFIX'),
      ...(!root && prefix && fiber.config?.complete === true ? { complete: true } : {}) }
  }
  const inheritedSection = (scope: ScopeKey, name: string): PromptSection | undefined => {
    const captured = options.personaCapture?.records(scope).find(record => record.name === name)
    if (captured !== undefined) return captured.section
    for (const parent of [...scopeChainOf(scope).slice(1), undefined]) {
      const fiber = parent === undefined
        ? [...(ctx.registry.get(SystemPrompt)?.fibers ?? [])].find(item => liveFiber(item) && scopeOf(item.ctx) === undefined)
        : officialAt(parent)
      if (fiber !== undefined) return sectionFromConfig(fiber, name, parent === undefined)
    }
    return undefined
  }
  const reportedDuplicates = new Set<string>()
  const warnOnce = (message: string): void => {
    if (reportedDuplicates.has(message)) return
    reportedDuplicates.add(message)
    if (options.warn !== undefined) options.warn(message)
    else ctx.logger?.warn?.(message)
  }
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const next = serialQueue.run('assembly', task)
    pending = next.then(() => {}, () => {})
    return next
  }
  const releaseNow = async (sessionId: string, agent?: Agent): Promise<void> => {
    const current = mounts.get(sessionId)
    if (current === undefined) return
    if (agent !== undefined && current.agent !== agent) return
    mounts.delete(sessionId)
    const soul = ctx.get(SOUL_SELF_SERVICE) as { detached?: (id: string, agent: Agent) => void } | undefined
    for (const id of current.moduleIds) soul?.detached?.(id, current.agent)
    ruleDiagnostics.invalidateIdentity(current.moduleIds)
    await current.fiber.dispose()
  }
  const release = async (sessionId: string, agent?: Agent): Promise<void> => {
    const current = mounts.get(sessionId)
    if (current !== undefined) await withAgent(current.agent, () => releaseNow(sessionId, agent))
  }

  const reject = (agent: Agent, item: PreparedAssembly, error: unknown): void => {
    let rejected = rejectedVersions.get(agent)
    if (rejected === undefined) { rejected = new Map(); rejectedVersions.set(agent, rejected) }
    let versions = rejected.get(item.moduleId)
    if (versions === undefined) { versions = new Map(); rejected.set(item.moduleId, versions) }
    versions.set(sourceInputs.get(item)?.version ?? '', failureReason(error))
    if (lastGood.get(agent)?.get(item.moduleId) === item) lastGood.get(agent)?.delete(item.moduleId)
  }

  const mount = async (agent: Agent, prepared: PreparedAssembly[], duplicateIdentities: DuplicateIdentity[], stamp: string, content: ReadonlyMap<string, string>,
    dependencies: ReadonlyMap<string, string>, assertCurrent?: () => void): Promise<void> => withAgent(agent, async () => {
    assertCurrent?.()
    for (const item of prepared) for (const name of item.services) {
      if (agent.ctx.get(name) === undefined) throw Object.assign(new Error(`模块 ${item.moduleId} 挂载所需宿主能力不可用：${name}`), { sourceModuleId: item.moduleId })
    }
    let current = mounts.get(agent.id)
    if (current === undefined) {
      let scope: Context | undefined
      const root = agent.ctx.plugin({ name: 'prompt-tool-assembly', apply: (scopeCtx: Context) => { scope = scopeCtx } })
      try { await root } catch (error) { await root.dispose(); throw error }
      if (scope === undefined) { await root.dispose(); throw new Error('运行时配装作用域未初始化') }
      let rules: ReturnType<typeof createRuleRuntime>
      try { rules = createRuleRuntime(scope, { agent, externalAssembly: true, onOutcome: ruleDiagnostics.record, variableStore, standingMountFor: await loadStandingMountFor(), manifestCheck, soulReminder: soulReminderOf(ctx), persona: {
        inherited: name => { const key = scopeOf(agent.ctx); return key === undefined ? undefined : inheritedSection(key, name) },
        suspend: name => { const key = scopeOf(agent.ctx); return key === undefined ? undefined : options.personaCapture?.records(key).find(record => record.name === name)?.suspend() },
      } }) }
      catch (error) { await root.dispose(); throw error }
      const record: Mounted = { agent, scope, rules, modules: new Map(), shared: new Map(), prepared: [], moduleIds: [],
        stamp: '', content: new Map(), dependencies: new Map(), live: true, committed: false, mutating: false,
        fiber: { dispose: () => {} } }
      const disposeFiber = ctx.effect(() => async () => {
        record.live = false
        for (const slot of [...record.modules.values(), ...record.shared.values()]) { slot.live = false; slot.off() }
        try { rules.dispose() } finally { await root.dispose() }
      }, `prompt-tool assembly ${agent.id}`)
      record.fiber = { dispose: async () => { await disposeFiber() } }
      mounts.set(agent.id, record)
      current = record
    }
    const record = current
    const promote = (): void => {
      if (!record.live || !record.committed || record.mutating || !active || disposed.has(agent)) return
      let good = lastGood.get(agent)
      if (good === undefined) { good = new Map(); lastGood.set(agent, good) }
      for (const item of record.prepared) {
        const slots = [...record.modules.values(), ...record.shared.values()].filter(slot => slot.owners.includes(item))
        if (slots.every(slot => slot.ready && slot.failed === undefined)) good.set(item.moduleId, item)
      }
    }
    const disposeSlot = async (slot: Slot): Promise<void> => { slot.live = false; slot.off(); await slot.fiber.dispose() }
    const applyCapability = async (scopeCtx: Context, item: PreparedAssembly, module: PreparedAssembly['modules'][number]): Promise<void> => {
      const result = await module.apply(scopeCtx, module.config, { agent, sourceModuleId: item.moduleId,
        sourceModuleDir: sourceInputs.get(item)!.dir, recoveryState })
      if (typeof result === 'function') scopeCtx.effect(() => result as () => void, module.id)
    }
    const createSlot = async (map: Map<string, Slot>, key: string, owners: PreparedAssembly[], apply: (scopeCtx: Context) => Promise<void>, signature?: string): Promise<void> => {
      const fiber = record.scope.plugin({ name: `prompt-tool-${map === record.modules ? 'module' : 'shared'}:${key}`,
        inject: [...new Set(owners.flatMap(item => [...item.services]))], apply })
      const slot: Slot = { fiber, owners, ready: false, live: true, off: () => {}, ...(signature === undefined ? {} : { signature }) }
      map.set(key, slot)
      slot.off = initialization.observe(fiber, {
        ready: () => { if (slot.live) { slot.ready = true; promote() } },
        failed: error => {
          if (!slot.live || !record.live || !active || disposed.has(agent) || map.get(key) !== slot) return
          slot.failed = error
          if (record.mutating || !record.committed) return
          for (const item of slot.owners) { reject(agent, item, error); publication.schedule(item.moduleId) }
          warn(new Error(`模块 ${slot.owners.map(item => item.moduleId).join('、')} 初始化失败：${failureReason(error)}`, { cause: error }))
        },
      })
      try {
        await fiber
        await initialization.settled([fiber])
        if (slot.failed !== undefined) throw slot.failed
      } catch (error) {
        await disposeSlot(slot)
        map.delete(key)
        throw Object.assign(new Error(`模块 ${owners.map(item => item.moduleId).join('、')} 挂载失败：${failureReason(error)}`, { cause: error }), { sourceModuleIds: owners.map(item => item.moduleId) })
      }
    }
    const previousModuleIds = record.moduleIds
    record.mutating = true
    try {
      const desired = new Set(prepared.map(item => item.moduleId))
      for (const [id, slot] of record.modules) if (!desired.has(id) || !prepared.includes(slot.owners[0]!) || !slot.live || slot.failed !== undefined) {
        await disposeSlot(slot); record.modules.delete(id)
      }
      for (const item of prepared) {
        const capabilities = item.modules.filter(module => PRIVATE_SERVICES[module.id] === undefined || module.id === 'retrieval')
        if (capabilities.length > 0 && !record.modules.has(item.moduleId)) await createSlot(record.modules, item.moduleId, [item], async scopeCtx => {
          for (const module of capabilities) await applyCapability(scopeCtx, item, module)
        })
      }
      const shared = new Map<string, { owners: PreparedAssembly[]; item: PreparedAssembly; module: PreparedAssembly['modules'][number]; signature: string }>()
      for (const item of prepared) for (const module of item.modules) {
        if (PRIVATE_SERVICES[module.id] === undefined || module.id === 'retrieval' || shared.has(module.id)) continue
        const owners = prepared.filter(source => source.modules.some(candidate => candidate.id === module.id))
        shared.set(module.id, { owners, item, module, signature: JSON.stringify([owners.map(owner => owner.moduleId), item.moduleId, module.config]) })
      }
      for (const [id, slot] of record.shared) if (shared.get(id)?.signature !== slot.signature || !slot.live || slot.failed !== undefined) { await disposeSlot(slot); record.shared.delete(id) }
      for (const [id, entry] of shared) {
        const old = record.shared.get(id)
        if (old !== undefined) old.owners = entry.owners
        else await createSlot(record.shared, id, entry.owners, scopeCtx => applyCapability(scopeCtx, entry.item, entry.module), entry.signature)
      }
      if (!active || disposed.has(agent)) { await releaseNow(agent.id, agent); return }
      assertCurrent?.()
      // 来源授权与规则提交同栈完成；求值失败先恢复授权，再进入异步回滚。
      record.moduleIds = prepared.map(item => item.moduleId)
      record.rules.replace(prepared.filter(item => item.rules.length > 0).map(item => ({ moduleId: item.moduleId, rules: item.rules })))
      if (record.rules.needsProgramRoot()) await ensureProgramRoot(agent)
      ruleDiagnostics.invalidateIdentity([...new Set([...record.prepared.filter(item => !prepared.includes(item)).map(item => item.moduleId),
        ...prepared.filter(item => !record.prepared.includes(item)).map(item => item.moduleId)])])
      record.prepared = prepared
      record.dependencies = dependencies
      record.stamp = stamp; record.content = content; record.committed = true
      const soul = ctx.get(SOUL_SELF_SERVICE) as { attached?: (id: string, agent: Agent, boundary: number) => Promise<void>; detached?: (id: string, agent: Agent) => void } | undefined
      for (const id of previousModuleIds) if (!record.moduleIds.includes(id)) soul?.detached?.(id, agent)
      const boundary = typeof agent.session.readonlyView === 'function' ? agent.session.readonlyView().seq - 1 : agent.session.snapshotEvents().reduce((max, event) => Math.max(max, event.seq), -1)
      for (const id of record.moduleIds) if (!previousModuleIds.includes(id)) {
        void soul?.attached?.(id, agent, boundary).catch(error => warnOnce(`Soul参与界线登记失败：${String(error)}`))
      }
      for (const item of duplicateIdentities) {
        const where = item.channel === 'kind' ? `显式 sourceKind ${JSON.stringify(item.identity)}` : `去重身份 ${JSON.stringify(item.identity)}`
        warnOnce(item.suspectedCopy
          ? `模块 ${item.moduleIds.join('、')} 疑似由复制产生同一个${where}（dedupe: session/batch）：去重按模块各记一份，两份正文都会注入，请改 rule id 或显式 identity 以区分`
          : `模块 ${item.moduleIds.join('、')} 声明了同一个${where}（dedupe: session/batch）：去重按模块各记一份，两模块各自注入；同一模块内才共享这份去重`)
      }
    } catch (error) {
      record.moduleIds = previousModuleIds
      if (error !== null && typeof error === 'object' && 'recoveryFailed' in error && error.recoveryFailed === true) {
        await releaseNow(agent.id, agent)
      }
      throw error
    } finally { record.mutating = false }
    promote()
  })

  const assemblyStamp = (ids: readonly string[]): string => readModulesRevision(options.moduleRoot, ids)
  const readAssemblyModuleIds = (): readonly string[] => {
    const { source } = readStorageConfig(options.moduleRoot)
    readLayerSettings(source.layerSettings)
    return options.enabledModules(source)
  }
  type Definition = { dir: string; stamp: string } & ReturnType<typeof readRuntimeModuleSpec>
  type DefinitionSource = Definition | { error: unknown; stamp?: string; dependencies?: ReadonlyMap<string, string> }
  const readSources = new Map<string, DefinitionSource>()
  const readDefinitions = (ids: readonly string[], files = new Map<string, string>(), targets?: readonly string[], restoreRules = false) => new Map<string, DefinitionSource>(ids.map(id => {
    let stamp: string | undefined
    try {
      assertModuleId(id)
      const dir = resolveModuleDir(id, options.moduleRoot)
      const file = join(dir, RULES_DIR, RULES_SETTINGS_FILE)
      stamp = fileStamp(file)
      files.set(file, stamp)
      if (restoreRules && stamp === '') {
        restoreModuleRules(dir)
        stamp = fileStamp(file)
        files.set(file, stamp)
      }
      const previous = readSources.get(id)
      if (targets && !targets.includes(id) && previous?.stamp === stamp
        && (!('error' in previous) || previous.dependencies === undefined || dependenciesCurrent(previous.dependencies))) return [id, previous]
      return [id, { dir, stamp, ...readRuntimeModuleSpec(dir, previous && 'snapshot' in previous ? previous.snapshot : undefined) }]
    } catch (error) {
      warnOnce(`模块 ${id} 读取失败：${failureReason(error)}`)
      return [id, { error, stamp }]
    }
  }))
  const sourceSignature = (source: DefinitionSource): string =>
    'signature' in source ? source.signature : `error:${failureReason(source.error)}`
  const unchanged = (definitions: ReturnType<typeof readDefinitions>, previous: ReadonlyMap<string, string>): boolean => {
    if (definitions.size !== previous.size) return false
    const ids = previous.keys()
    for (const [id, source] of definitions) {
      if (id !== ids.next().value || sourceSignature(source) !== previous.get(id)) return false
    }
    return true
  }
  const currentDependencies = (item: PreparedAssembly): boolean => {
    const files = sourceInputs.get(item)?.dependencies
    return files === undefined || dependenciesCurrent(files)
  }
  const mountedDependenciesCurrent = (current: Mounted): boolean => dependenciesCurrent(current.dependencies)
  const watchSources = (): void => {
    const files = new Set([enableTablePath(options.moduleRoot), enableTablePath(userModulesDir()), ...publicationDependencies.keys()])
    for (const [file, listener] of watched) if (!files.has(file)) {
      unwatchFile(file, listener); watched.delete(file)
    }
    for (const file of files) if (!watched.has(file)) {
      const listener = (): void => {
        if (!active) return
        try {
          if (isCurrentPublication?.(file) === true) return
          const ids = options.enabledModules(), stamp = assemblyStamp(ids)
          const agents = new Set([...knownAgents, ...(ctx.get('agents')?.list() ?? [])])
          let changed = processStamp !== stamp || !dependenciesCurrent(publicationDependencies)
          let definitions: ReturnType<typeof readDefinitions> | undefined
          for (const agent of agents) {
            if (disposed.has(agent)) continue
            const current = mounts.get(agent.id)
            if (current?.stamp === stamp && mountedDependenciesCurrent(current)) continue
            if (current !== undefined && mountedDependenciesCurrent(current)
              && unchanged(definitions ??= readDefinitions(ids), current.content)) current.stamp = stamp
            else changed = true
          }
          if (changed) publication.schedule()
        } catch { publication.schedule() }
      }
      watched.set(file, listener)
      watchFile(file, { persistent: false, interval: 200 }, listener)
    }
  }
  const replace = async (targets: readonly Agent[], retry: readonly string[] | boolean = false, attempt = 0,
    expected?: { id: string; generation: string }, moduleIds?: readonly string[]): Promise<boolean> => {
    const files = new Map([options.moduleRoot, userModulesDir()].map(root => {
      const file = enableTablePath(root)
      return [file, fileStamp(file)] as const
    }))
    const observed = new Map<string, string>()
    isCurrentPublication = file => files.has(file) ? fileStamp(file) === files.get(file)
      : observed.has(file) && dependencyStamp(file) === observed.get(file)
    const ids = [...readAssemblyModuleIds()]
    const stamp = assemblyStamp(ids)
    const scopedIds = stamp === processStamp ? moduleIds : undefined
    watchSources()
    const live = targets.filter(agent => active && !disposed.has(agent))
    const affected = live.filter(agent => scopedIds === undefined || scopedIds.some(id =>
      ids.includes(id) || mounts.get(agent.id)?.moduleIds.includes(id)))
    const failures: Error[] = []
    const candidates = []
    const definitions = readDefinitions(ids, files, scopedIds, expected === undefined)
    if (expected !== undefined) {
      const source = definitions.get(expected.id) ?? readDefinitions([expected.id], files).get(expected.id)!
      if ('error' in source) throw source.error
      if (source.generation !== expected.generation) throw new ModuleWriteError('模块定义已更新，请重新读取', 409, 'rules-conflict')
    }
    const signatureSnapshot = new Map([...definitions].map(([id, source]) => [id, sourceSignature(source)]))
    const batchCurrent = (): boolean => JSON.stringify(options.enabledModules()) === JSON.stringify(ids)
      && dependenciesCurrent(files, fileStamp) && dependenciesCurrent(observed)
    const stale = new Error('模块定义在准备期间持续变化，已安排重新发布')
    const retryChanged = (): Promise<boolean> => {
      if (attempt < 3) return replace(targets, retry, attempt + 1, expected, moduleIds)
      publication.schedule()
      throw stale
    }
    const preparedDefinitions = new Map<string, { item: PreparedAssembly; dependencies: Map<string, string>; version: string } | { error: unknown; dependencies: Map<string, string> }>()
    const prepare = async (id: string, source: Definition) => {
      let result = preparedDefinitions.get(id)
      if (result === undefined) {
        const dependencies = new Map<string, string>()
        try {
          const item = await prepareDefinition(options.moduleRoot, id, source.dir, source.spec, undefined, file => {
            if (!dependencies.has(file)) dependencies.set(file, dependencyStamp(file))
            if (!observed.has(file)) observed.set(file, dependencies.get(file)!)
          })
          result = { item, dependencies, version: source.signature + JSON.stringify([...dependencies]) }
        } catch (error) { result = { error, dependencies } }
        preparedDefinitions.set(id, result)
      }
      if ('error' in result) throw result.error
      return result
    }
    const rememberDependencies = (item: PreparedAssembly): void => {
      for (const [file, version] of sourceInputs.get(item)?.dependencies ?? []) {
        if (!observed.has(file)) observed.set(file, version)
      }
    }
    const processCandidates = new Map<string, PreparedAssembly | null>()
    for (const [id, source] of definitions) {
      try {
        if ('error' in source) {
          for (const [file, version] of source.dependencies ?? []) if (!observed.has(file)) observed.set(file, version)
          throw source.error
        }
        if (!source.spec.rules?.some(rule => rule.executionScope === 'process')) { processCandidates.set(id, null); continue }
        const old = processSources.get(id)
        if (old !== undefined && sourceInputs.get(old)?.signature === source.signature && currentDependencies(old)) {
          requireServices(old.services, name => ctx.get(name) !== undefined)
          rememberDependencies(old)
          processCandidates.set(id, old)
        } else {
          const { item, dependencies, version } = await prepare(id, source)
          requireServices(item.services, name => ctx.get(name) !== undefined)
          sourceInputs.set(item, { dir: source.dir, signature: source.signature, generation: source.generation, version, dependencies })
          processCandidates.set(id, item)
        }
      } catch (error) {
        if (isBroken(error)) processCandidates.set(id, null)
        failures.push(new Error(`模块 ${id}（进程）准备失败：${failureReason(error)}`, { cause: error }))
      }
    }
    for (const agent of affected) {
      const previous = mounts.get(agent.id)
      if (retry === true) rejectedVersions.delete(agent)
      else if (Array.isArray(retry)) for (const id of retry) rejectedVersions.get(agent)?.delete(id)
      const good = lastGood.get(agent)
      const goodSnapshot = good === undefined ? undefined : new Map(good)
      const prepared: PreparedAssembly[] = []
      const previousSources = new Map(previous?.prepared.map(item => [item.moduleId, item]))
      for (const [id, source] of definitions) {
        try {
          if ('error' in source) throw source.error
          const old = previousSources.get(id)
          const oldInputs = old === undefined ? undefined : sourceInputs.get(old)
          let item: PreparedAssembly
          let version: string
          let dependencies: ReadonlyMap<string, string>
          if (old !== undefined && oldInputs?.signature === source.signature && currentDependencies(old)) {
            item = old
            version = oldInputs.version
            dependencies = oldInputs.dependencies
            rememberDependencies(old)
          } else {
            const definition = await prepare(id, source)
            dependencies = definition.dependencies
            version = definition.version
            item = definition.item
          }
          requireServices(item.services, name => agent.ctx.get(name) !== undefined)
          if (rejectedVersions.get(agent)?.get(id)?.has(version)) {
            failures.push(new Error(`模块 ${id}（Agent ${agent.id}）上次发布失败：${rejectedVersions.get(agent)!.get(id)!.get(version)}`))
            const fallback = good?.get(id)
            if (fallback !== undefined) prepared.push(fallback)
          } else {
            rejectedVersions.get(agent)?.delete(id)
            if (item !== old) {
              const definition = item
              item = {
                ...definition,
                rules: instantiateCompiledRules(definition.rules),
                modules: definition.modules.map(module => ({ ...module, config: structuredClone(module.config) })),
              }
              sourceInputs.set(item, { dir: source.dir, signature: source.signature, generation: source.generation, version, dependencies })
            }
            prepared.push(item)
          }
        }
        catch (error) {
          failures.push(new Error(`模块 ${id}（Agent ${agent.id}）准备失败：${failureReason(error)}`, { cause: error }))
          const fallback = isBroken(error) ? undefined : good?.get(id)
          if (fallback !== undefined) prepared.push(fallback)
        }
        await new Promise<void>(resolve => setImmediate(resolve))
      }
      candidates.push({ agent, prepared, previous: previous === undefined ? undefined : { ...previous }, goodSnapshot })
    }
    if (!batchCurrent()) return retryChanged()
    for (const item of candidates.flatMap(candidate => candidate.prepared)) {
      for (const message of item.warnings) warnOnce(message)
    }
    if (!active) return false
    await readPersonaKnowledge()
    if (!batchCurrent()) return retryChanged()
    const validatePrepared = (agent: Agent, prepared: PreparedAssembly[]): void => {
      validateCrossModuleGroups(prepared)
      const sections = { main: completeSectionsOf(prepared, 'main'), subagent: completeSectionsOf(prepared, 'subagent') }
      for (const [audience, complete] of Object.entries(sections)) {
        if (complete.length > 1) throw new Error(`${audience} 有多个生效 complete 段：${complete.join('、')}`)
      }
      const appendModules = {
        main: prepared.filter(item => hasSectionAppend(item.rules, 'main')).map(item => item.moduleId),
        subagent: prepared.filter(item => hasSectionAppend(item.rules, 'subagent')).map(item => item.moduleId),
      }
      const audience = isDelegated(agent.session) ? 'subagent' : 'main'
      if (appendModules[audience].length > 0 && sections[audience].length > 0) {
        throw new Error(`Agent ${agent.id} 的 ${audience} 同时声明了 sections.append（${appendModules[audience].join('、')}）与 complete；请在同一受众二选一`)
      }
    }
    for (const { agent, prepared } of candidates) validatePrepared(agent, prepared)
    validateCrossModuleGroups([...processCandidates.values()].filter((source): source is PreparedAssembly => source !== null))
    const changed: typeof candidates = []
    try {
      for (const candidate of candidates) {
        if (!active || disposed.has(candidate.agent)) continue
        changed.push(candidate)
        while (true) {
          try {
            await mount(candidate.agent, candidate.prepared, duplicateDedupeIdentities(candidate.prepared), stamp, signatureSnapshot, observed,
              () => { if (!batchCurrent()) throw stale })
            break
          } catch (error) {
            const sourceIds = error !== null && typeof error === 'object'
              ? 'sourceModuleIds' in error && Array.isArray(error.sourceModuleIds) ? error.sourceModuleIds
                : 'sourceModuleId' in error ? [error.sourceModuleId] : [] : []
            const failed = candidate.prepared.filter(item => sourceIds.includes(item.moduleId))
            if (failed.length === 0) throw error
            for (const item of failed) {
              failures.push(new Error(`模块 ${item.moduleId}（Agent ${candidate.agent.id}）发布失败：${failureReason(error)}`, { cause: error }))
              reject(candidate.agent, item, error)
            }
            candidate.prepared = candidate.prepared.flatMap(item => {
              if (!failed.includes(item)) return [item]
              const fallback = lastGood.get(candidate.agent)?.get(item.moduleId)
              return fallback !== undefined && fallback !== item ? [fallback] : []
            })
            validatePrepared(candidate.agent, candidate.prepared)
          }
        }
        await new Promise<void>(resolve => setImmediate(resolve))
        if (!batchCurrent()) throw stale
      }
    } catch (error) {
      const restoreErrors: unknown[] = []
      for (const { agent, previous, goodSnapshot } of changed.reverse()) {
        if (!active || disposed.has(agent)) continue
        try {
          if (goodSnapshot === undefined) lastGood.delete(agent)
          else lastGood.set(agent, new Map(goodSnapshot))
          if (error !== null && typeof error === 'object' && 'recoveryFailed' in error && error.recoveryFailed === true && !mounts.has(agent.id)) continue
          if (previous?.agent === agent) await mount(agent, previous.prepared, [], previous.stamp, previous.content, previous.dependencies)
          else await release(agent.id, agent)
        } catch (restoreError) {
          restoreErrors.push(restoreError)
          try { await release(agent.id, agent) } catch (cleanupError) { restoreErrors.push(cleanupError) }
        }
      }
      if (restoreErrors.length > 0) {
        throw new AggregateError([error, ...restoreErrors],
          `切换装配失败（${failureReason(error)}），且恢复原有装配也失败（${restoreErrors.map(failureReason).join('；')}）`)
      }
      if (error === stale) return retryChanged()
      throw error
    }
    if (!active) return false
    for (const [id, item] of processCandidates) {
      if (item === null && !processSources.has(id)) continue
      let accepted = false
      await processControls.publish(id, item, () => accepted = active && batchCurrent())
      if (!active) return false
      if (!accepted) return retryChanged()
      if (item === null) processSources.delete(id)
      else processSources.set(id, item)
      if (!batchCurrent()) return retryChanged()
    }
    processControls.retain(ids)
    for (const id of processSources.keys()) if (!definitions.has(id)) processSources.delete(id)
    processStamp = stamp
    readSources.clear()
    for (const [id, source] of definitions) {
      const prepared = preparedDefinitions.get(id)
      readSources.set(id, prepared && 'error' in prepared ? { ...prepared, stamp: source.stamp } : source)
    }
    publicationDependencies = observed
    watchSources()
    for (const { agent, prepared } of candidates) {
      const good = lastGood.get(agent)
      for (const id of good?.keys() ?? []) {
        const source = definitions.get(id)
        if (source === undefined || ('error' in source && isBroken(source.error))) good?.delete(id)
      }
      for (const item of prepared) {
        const source = definitions.get(item.moduleId), input = sourceInputs.get(item)
        if (source && 'generation' in source && input?.signature === source.signature) input.generation = source.generation
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, failures.map(failureReason).join('；'))
    return affected.length === live.length
  }
  const install = async (agent: Agent): Promise<void> => {
    knownAgents.add(agent)
    if (!active || disposed.has(agent) || mounts.get(agent.id)?.agent === agent) return
    try { await replace([agent]) } finally { isCurrentPublication = undefined }
  }
  const publication = createPublicationQueue({
    warn: message => warn(message),
    publish: (moduleIds, retry, expected) => serial(async () => {
      if (!active) return
      const known = new Set<Agent>([...(ctx.get('agents')?.list() ?? []), ...knownAgents, ...[...mounts.values()].map(mount => mount.agent)])
      if (moduleIds === undefined) {
        adoptingDeferred = deferredRules.size > 0
        deferredRules.clear()
      } else for (const id of moduleIds) if (deferredRules.delete(id)) adoptingDeferred = true
      const publish = () => replace([...known], retry, 0, expected, moduleIds)
      try {
        return expected ? await withModuleLock(options.moduleRoot, expected.id, publish) : await publish()
      }
      finally { adoptingDeferred = false; isCurrentPublication = undefined }
    }),
  })
  const activeAgents = (): Agent[] => [...new Set<Agent>([...(ctx.get('agents')?.list() ?? []), ...knownAgents])]
    .filter(agent => !disposed.has(agent))
  let lastReadError: string | undefined
  const ensureFresh = async (agent: Agent): Promise<void> => {
    if (!active || disposed.has(agent) || !knownAgents.has(agent)) return
    try {
      for (const id of deferredRules) publication.schedule(id)
      await publication.flush(undefined, false)
      await pending
      const ids = readAssemblyModuleIds()
      watchSources()
      const stamp = assemblyStamp(ids)
      const current = mounts.get(agent.id)
      const dependenciesUnchanged = current !== undefined && mountedDependenciesCurrent(current)
      if (current?.stamp !== stamp || !dependenciesUnchanged) {
        const definitions = dependenciesUnchanged ? readDefinitions(ids) : undefined
        if (current !== undefined && definitions !== undefined && unchanged(definitions, current.content)) {
          current.stamp = stamp
          for (const item of current.prepared) {
            const source = definitions.get(item.moduleId), input = sourceInputs.get(item)
            if (source && 'generation' in source && input?.signature === source.signature) input.generation = source.generation
          }
        } else { publication.schedule(); await publication.flush(undefined, false) }
      }
      lastReadError = undefined
    } catch (error) {
      const message = failureReason(error)
      if (message !== lastReadError) warn(error)
      lastReadError = message
    }
  }

    const listeners = [
      installToolStepAssembly(ctx, {
        knows: agent => knownAgents.has(agent), ensureFresh,
        assemble: (context, invoke) => {
          const ids = [...(mounts.get(context.agent!.id)?.moduleIds ?? [])]
          const soul = ctx.get(SOUL_SELF_SERVICE) as { withEvidence?: <T>(ids: readonly string[], agent: Agent, signal: AbortSignal | undefined, callback: () => Promise<T>) => Promise<T> } | undefined
          const assemble = () => withAgent(context.agent!, async () => {
            if (JSON.stringify(mounts.get(context.agent!.id)?.moduleIds ?? []) !== JSON.stringify(ids)) throw new Error('证据准备期间装配模块已变化')
            try { mounts.get(context.agent!.id)?.rules.prepareAssembly(context) } catch (error) {
              if (error !== null && typeof error === 'object' && 'recoveryFailed' in error && error.recoveryFailed === true) await releaseNow(context.agent!.id, context.agent)
              warn(error)
            }
            context.signal?.throwIfAborted()
            return invoke()
          })
          return soul?.withEvidence ? soul.withEvidence(ids, context.agent!, context.signal, assemble) : assemble()
        },
        prepareToolSurface: context => mounts.get(context.agent!.id)?.rules.prepareToolSurface(context),
        settlePresentation: (assembly, context) => mounts.get(context.agent!.id)?.rules.settlePresentation(assembly, context) ?? Promise.resolve(assembly),
        settle: (assembly, context) => mounts.get(context.agent!.id)?.rules.settleToolSurface(assembly, context) ?? Promise.resolve(assembly),
      }),
      ctx.on('agent/pre-step', async ({ agent }, next) => {
        if (deferredRules.size > 0 || adoptingDeferred) await ensureFresh(agent)
        return next()
      }, { prepend: true }),
      ctx.on('agent/created', async ({ agent }) => {
        await serial(async () => {
          try {
            await install(agent)
          } catch (error) {
            warn(error)
          }
        })
        return undefined
      }),
      ctx.on('agent/disposed', ({ agent }) => {
        disposed.add(agent)
        knownAgents.delete(agent)
        void serial(() => release(agent.id, agent)).catch(warn)
      }),
    ]
  ctx.effect(() => () => {
    active = false
    for (const remove of listeners) remove()
    for (const [file, listener] of watched) unwatchFile(file, listener)
    watched.clear()
    readSources.clear()
    knownAgents.clear()
    deferredRules.clear()
    processControls.withdraw()
    processSources.clear()
    publicationDependencies = new Map()
    return publication.dispose().then(() => pending).then(async () => {
      await processControls.dispose()
      for (const id of mounts.keys()) await release(id)
    })
  }, 'prompt-tool assembly runtime')
  let existing: readonly Agent[] = []
  try { existing = ctx.get('agents')?.list() ?? [] } catch (error) { warn(error) }
  if (existing.length === 0) publication.schedule()
  else {
    for (const agent of existing) knownAgents.add(agent)
    void serial(async () => {
      try { await replace(existing) } finally { isCurrentPublication = undefined }
    }).catch(warn)
  }
  return {
    settled: async () => {
      let previous: Promise<void>
      do {
        await initialization.settled()
        await publication.settled()
        previous = pending
        await previous
      } while (previous !== pending)
    },
    moduleWarnings: () => {
      const warnings = new Set<string>()
      for (const mount of mounts.values()) {
        if (!mount.committed) continue
        for (const item of mount.prepared) for (const message of item.warnings) warnings.add(message)
      }
      return [...warnings]
    },
    moduleIds: (sessionId) => mounts.get(sessionId)?.moduleIds ?? [],
    ruleDiagnostics: () => active ? ruleDiagnostics.snapshot() : emptyRuleDiagnostics(),
    schedule: moduleId => {
      if (!active) return
      if (moduleId !== undefined) deferredRules.delete(moduleId)
      publication.schedule(moduleId)
    },
    adoptAtNextRequest: moduleId => {
      if (!active) return false
      if (options.enabledModules().includes(moduleId)) deferredRules.add(moduleId)
      return true
    },
    publicationFailures: () => publication.failures(),
    moduleGenerations: moduleId => {
      const enabled = options.enabledModules().includes(moduleId)
      return activeAgents().flatMap(agent => {
        const item = mounts.get(agent.id)?.prepared.find(source => source.moduleId === moduleId)
        if (!enabled && item === undefined) return []
        const generation = item && sourceInputs.get(item)?.generation
        return [{ agentId: agent.id, ...(generation === undefined ? {} : { generation }) }]
      })
    },
    refresh: async (moduleId, expectedGeneration) => {
      if (!active) throw new Error('运行时配装已释放')
      try {
        if (moduleId === undefined || expectedGeneration === undefined) await publication.flush(moduleId, true)
        else await publication.flushVersion(moduleId, expectedGeneration)
      } catch (error) {
        if (error instanceof ModuleWriteError && error.code === 'rules-conflict') throw error
        throw new AggregateError([error], `运行时配装更新失败：${failureReason(error)}`)
      }
    },
    dispose: async () => {
      active = false
      for (const remove of listeners) remove()
      for (const [file, listener] of watched) unwatchFile(file, listener)
      watched.clear()
      readSources.clear()
      deferredRules.clear()
      knownAgents.clear()
      processControls.withdraw()
      processSources.clear()
      publicationDependencies = new Map()
      await publication.dispose()
      await pending
      await processControls.dispose()
      for (const id of mounts.keys()) await release(id)
    },
  }
}
