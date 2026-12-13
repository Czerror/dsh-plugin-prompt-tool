import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { toolServiceName } from '../../../engine/service-names.mjs'
import type { toolScopeSnapshot } from '../../../engine/tool-scope.mjs'
import type { delegateDependencyLookup } from '../../../engine/tool-definition.mjs'
import type { ModuleSpec } from '../../host/module-spec.ts'
import type { createGenerationRecoveryState } from '../../host/generation-recovery-state.ts'
import { compileCustomTool } from '../../host/custom-tools.ts'
import { OFFICIAL_RECIPE_ROWS, enabledRowIds } from '../../shared/capabilities/module-configuration.ts'
import type { ModuleFacts } from '../../shared/capabilities/module-configuration.ts'
import { byLegacy, capabilityDefinition, parseCapabilities } from '../../shared/capabilities/catalog.ts'
import type { CapabilityDeclaration, CapabilityMode } from '../../shared/capabilities/catalog.ts'
import { prepareOfficial } from './official-provider.ts'

export type CapabilityState = import('../../shared/bridge-contract.ts').CapabilityStatus['state']
export type VisibilityObserver = (snapshot: ReturnType<typeof toolScopeSnapshot> | undefined, missing: ReturnType<typeof delegateDependencyLookup>) => void

export interface CapabilityMount {
  agent: Agent
  sourceModuleId: string
  sourceModuleDir: string
  recoveryState: ReturnType<typeof createGenerationRecoveryState>
  observeVisibility?(refresh: VisibilityObserver): void
  report(state: CapabilityState, reason?: string): void
}

export interface PreparedCapability {
  id: string
  use: string
  mode: CapabilityMode
  tools: string[]
  audience?: 'main' | 'subagent'
  services: string[]
  shared: boolean
  config: Record<string, unknown>
  apply(ctx: Context, config: Record<string, unknown>, options: CapabilityMount): unknown
}

export interface PrepareCapabilitiesOptions {
  spec: ModuleSpec
  params: Record<string, unknown>
  facts: ModuleFacts
  moduleRoot: string
  moduleDir: string
  engineDir: string
  warnings: string[]
}

interface EngineModule {
  apply: PreparedCapability['apply']
  inject?: readonly string[]
  configContract?: { parse(value: unknown, name: string): unknown }
}

export async function prepareCapabilities({ spec, facts, moduleRoot, engineDir, warnings }: PrepareCapabilitiesOptions): Promise<PreparedCapability[]> {
  const declarations: CapabilityDeclaration[] = parseCapabilities(spec.capabilities, spec.modules)
  const explicit = new Set(declarations.map(row => row.use))
  for (const id of [...(facts.disabledRows ?? []), ...enabledRowIds(facts)]) {
    if (OFFICIAL_RECIPE_ROWS.includes(id)) warnings.push('模块 ' + spec.id + ' 声明了旧版官方组合 ' + id + '，沿用会话预设。如需补齐工具请显式声明 capabilities。')
  }
  for (const id of enabledRowIds(facts)) {
    const definition = byLegacy.get(id)
    if (definition && !explicit.has(definition.use)) declarations.push({ use: definition.use })
  }
  const prepared: PreparedCapability[] = []
  for (const declaration of declarations) {
    const { use, mode = 'ensure', audience } = declaration
    const definition = capabilityDefinition(use)
    if (definition.package) {
      prepared.push(...prepareOfficial(definition, declaration))
      continue
    }
    const id = definition.legacy!
    if (id === 'rule-engine' || facts.disabledRows?.includes(id)) continue
    const config = { ...(audience === 'subagent' ? facts.subagentConfigs?.[id] : facts.effectiveConfigs?.[id]) }
    let tools = [...definition.tools]
    if (id === 'tool-config-engine') {
      const compiled = (spec.customTools ?? []).map(tool => compileCustomTool(tool as Record<string, unknown>))
      tools = compiled.filter(tool => tool.enabled !== false).map(tool => String(tool.name))
      config.tools = compiled
      config.resourceRoot = pathToFileURL(moduleRoot + sep).href
      delete config.presetRoot
    }
    const base = { id, use, tools, mode, audience, shared: definition.shared, config }
    if (mode === 'disable' || config.enabled === false) {
      prepared.push({ ...base, services: [], apply: (_ctx, _config, options) => options.report('disabled') })
      continue
    }
    const driver: EngineModule = await import(pathToFileURL(join(engineDir, id + '.mjs')).href)
    driver.configContract?.parse(config, id)
    const services = new Set(driver.inject)
    if (definition.moduleService) {
      services.add('tools')
      services.add(toolServiceName(id))
    }
    prepared.push({ ...base, services: [...services], apply: driver.apply })
  }
  return prepared
}
