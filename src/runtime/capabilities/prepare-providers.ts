import { sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { pluginContracts } from '../../engine/capabilities/options.ts'
import { toolServiceName } from '../../engine/service-names.mjs'
import type { toolScopeSnapshot } from '../../engine/tool-scope.mjs'
import type { delegateDependencyLookup } from '../../engine/tool-definition.mjs'
import type { ModuleSpec } from '../../host/module-spec.ts'
import type { createGenerationRecoveryState } from '../../host/generation-recovery-state.ts'
import { inspectCustomTools } from '../../host/custom-tools.ts'
import { runtimeDeclarations } from '../../host/module-capability-compat.ts'
import type { ModuleFacts } from '../../shared/capabilities/module-configuration.ts'
import { capabilityDefinition } from '../../shared/capabilities/catalog.ts'
import type { CapabilityMode } from '../../shared/capabilities/catalog.ts'
import { prepareOfficial } from './official-provider.ts'

export type CapabilityState = import('../../shared/bridge-contract.ts').CapabilityStatus['state']
export type VisibilityObserver = (snapshot: ReturnType<typeof toolScopeSnapshot> | undefined, missing: ReturnType<typeof delegateDependencyLookup>) => void

export type CapabilityMount = {
  agent: Agent
  sourceModuleId: string
  sourceModuleDir: string
  recoveryState: ReturnType<typeof createGenerationRecoveryState>
  observeVisibility?(refresh: VisibilityObserver): void
  report(state: CapabilityState, reason?: string): void
}

export interface CapabilityRequest {
  id: string
  use: string
  mode: CapabilityMode
  tools: string[]
  audience?: 'main' | 'subagent'
  disabledReason?: string
  shared: boolean
  config: Record<string, unknown>
}

export interface PreparedCapability extends CapabilityRequest {
  services: string[]
  apply(ctx: Context, config: Record<string, unknown>, options: CapabilityMount): unknown
}

export function isCapabilityDisabled(row: CapabilityRequest): boolean {
  return row.mode === 'disable' || row.config.enabled === false || row.disabledReason !== undefined
}

export function disabledCapability(row: CapabilityRequest): PreparedCapability {
  return { ...row, services: [], apply: (_ctx, _config, options) => options.report('disabled', row.disabledReason) }
}

export function capabilitiesForAudience<T extends CapabilityRequest>(modules: T[], audience: 'main' | 'subagent') {
  return modules.filter(row => !row.audience || row.audience === audience).map(row => {
    const allowed = row.config.audience
    if (allowed === undefined || allowed === 'all' || allowed === audience || !pluginContracts[row.id]?.fields.audience) return row
    return disabledCapability({ ...row, disabledReason: `moduleConfigs.${row.id}.audience 限定为 ${String(allowed)}` })
  })
}

interface EngineModule {
  apply: PreparedCapability['apply']
  inject?: readonly string[]
  configContract?: { parse(value: unknown, name: string): unknown }
}

export function selectCapabilities(spec: ModuleSpec, facts: ModuleFacts, warnings: string[]) {
  const declarations = runtimeDeclarations(spec, facts, warnings)
  const requests: (CapabilityRequest | PreparedCapability)[] = []
  const { compiled, errors } = inspectCustomTools(spec.customTools === undefined ? [] : spec.customTools)
  for (const declaration of declarations) {
    const { use, mode = 'ensure', audience } = declaration
    const definition = capabilityDefinition(use)
    if (definition.package) {
      requests.push(...prepareOfficial(definition, declaration))
      continue
    }
    const id = definition.legacy!
    if (id === 'rule-engine') continue
    const config = { ...(audience === 'subagent' ? facts.subagentConfigs?.[id] ?? facts.effectiveConfigs?.[id] : facts.effectiveConfigs?.[id]) }
    let tools = [...definition.tools]
    if (id === 'tool-config-engine') {
      tools = compiled.filter(tool => tool.enabled !== false).map(tool => String(tool.name))
      config.tools = compiled
      delete config.presetRoot
    }
    const disabledReason = facts.disabledRows?.includes(id) ? `当前平台 ${process.platform} 的组合配置已禁用 ${id}`
      : id === 'tool-config-engine' && !tools.length ? '尚无已启用的自定义工具' : undefined
    requests.push({ id, use, tools, mode, audience, shared: definition.shared, config, disabledReason })
  }
  return { requests, errors }
}

const drivers: Record<string, () => Promise<EngineModule>> = {
  'present-as': () => import('../../engine/present-as.mjs'),
  'tool-search': () => import('../../engine/tool-search.mjs'),
  'skill-search': () => import('../../engine/skill-search.mjs'),
  'tool-config-engine': () => import('../../engine/tool-config-engine.mjs'),
  'tool-git-bash': () => import('../../engine/tool-git-bash.mjs'),
  'instruction-hint': () => import('../../engine/instruction-hint.mjs'),
  'generation-recovery': () => import('../../engine/generation-recovery.mjs'),
  'soul-maintenance': () => import('../../engine/soul-maintenance.mjs'),
}

export async function prepareCapabilities(selection: ReturnType<typeof selectCapabilities>, moduleRoot: string): Promise<PreparedCapability[]> {
  if (selection.errors.length) throw new TypeError('invalid customTools: ' + selection.errors.join('; '))
  const prepared: PreparedCapability[] = []
  for (const request of selection.requests) {
    if (isCapabilityDisabled(request)) { prepared.push(disabledCapability(request)); continue }
    if ('apply' in request) { prepared.push(request); continue }
    const { id, use } = request
    if (capabilityDefinition(use).moduleService) {
      const service = toolServiceName(id)
      prepared.push({
        ...request, services: ['tools', service],
        config: pluginContracts[id]?.parse(request.config, id) ?? request.config,
        apply: (ctx, config, options) => ctx.get(service).mount(ctx, config, options),
      })
      continue
    }
    const config = id === 'tool-config-engine' ? { ...request.config, resourceRoot: pathToFileURL(moduleRoot + sep).href } : request.config
    const driver = await drivers[id]!()
    driver.configContract?.parse(config, id)
    prepared.push({ ...request, config, services: [...(driver.inject ?? [])], apply: driver.apply })
  }
  return prepared
}
