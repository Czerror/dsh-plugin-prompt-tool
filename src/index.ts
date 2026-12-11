import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { saveModuleParams } from './host/module-definition-edit.ts'
import { scheduleWebSurfaceRepair } from './web-surface.ts'
import { detectModels, invalidateModelCatalog, listAdvertisedModels } from './runtime/models.ts'
import type { ModelDetection } from './runtime/models.ts'
import { registerSettingsBridge } from './runtime/settings-bridge.ts'
import { installSessionActivities } from './runtime/session-activities.ts'
import { registerModuleImportTools } from './runtime/module-import-tools.ts'
import { registerModuleRuleTools } from './runtime/module-rule-tools.ts'
import { registerModuleFileTools } from './runtime/module-file-tools.ts'
import { registerModuleManifestTools } from './runtime/module-manifest-tools.ts'
import { registerModuleVariableTools } from './runtime/module-variable-tools.ts'
import { registerSoulLedgerTools } from './runtime/soul-ledger-tools.ts'
import { registerSoulStateTools } from './runtime/soul-state-tools.ts'
import { installSoulRuntime } from './runtime/soul-runtime.ts'
import { installSessionVariables } from './runtime/session-variables.ts'
import { installSoulKnowledge } from './runtime/soul-knowledge.ts'
import { installPreStepCoordinator } from './runtime/pre-step-coordinator.ts'
import { installPersonaCapture } from './runtime/persona-registration.ts'
import { registerTuiCommand } from './runtime/tui.ts'
import { registerTuiSettingsSection, settingsNamespace } from './runtime/tui-settings.ts'
import { ensureModuleSeed } from './host/module-catalog.ts'
import { moduleDirExists } from './host/module-dirs.ts'
import {
  Config,
  readModulesEnabled,
} from './config.ts'
import type { PromptSettings, RuntimeOptions } from './config.ts'
import { modulesDir } from './host/paths.ts'
import { enabledModuleIds, resolveRequestedModuleDir } from './host/config-store.ts'
import { ensureSkillSeed } from './host/skill-seed.ts'
import { createAgentAssembly } from './runtime/agent-assembly.ts'
import { installRegistryRoots } from '../engine/tool-registry-root.mjs'
import { installMcpToolOwners } from '../engine/mcp-tool-owners.mjs'
import type { AgentAssemblyRuntime } from './runtime/agent-assembly.ts'
import { emptyRuleDiagnostics } from './runtime/rule-diagnostics.ts'
import { resolveModuleToolTarget } from './host/module-tool-target.ts'
import { createManifestCheckReader } from './host/module-manifest-check.ts'
import type { ModuleToolHost } from './host/module-tool-target.ts'
import { DISCOVERY_SERVICE, MANIFEST_CHECK_SERVICE, SESSION_ACTIVITIES_SERVICE, toolServiceName } from '../engine/service-names.mjs'
import { createDiscoveryRegistry } from '../engine/discovery.mjs'
import { installOfficialToolLimitOwners } from '../engine/official-tool-limit-owners.mjs'

export const name = 'prompt-tool'
export const inject = ['commands', 'llm']

function warn(ctx: Context, message: string): void {
  try {
    ctx.logger?.warn(message)
  } catch {
  }
}

export function apply(ctx: Context, configIn: Config): void {
  ctx.effect(() => installRegistryRoots(ctx))
  ctx.effect(() => installMcpToolOwners(ctx))
  ctx.effect(() => installOfficialToolLimitOwners(ctx))
  const settingsNs = settingsNamespace(ctx)
  ensureModuleSeed(modulesDir(), message => warn(ctx, message))
  ensureSkillSeed()
  const readConfig = () => ({
    modulesEnabled: readModulesEnabled({ modulesEnabled: configIn.modulesEnabled?.get() }),
  })
  const config = readConfig()
  let assembly: AgentAssemblyRuntime | undefined
  const modelsState = (): ModelDetection => detectModels(ctx)
  const getModelsState = (): ModelDetection => modelsState()
  const runtime: RuntimeOptions = {
    ...config,
  }
  const refreshModuleRuntime = async (id: string, generation?: string): Promise<void> => {
    await assembly?.refresh(id, generation)
  }

  const sessionActivities = installSessionActivities(ctx)
  ctx.provide(SESSION_ACTIVITIES_SERVICE, sessionActivities)

  const settingsBridge = registerSettingsBridge(ctx, {
    ns: settingsNs,
    models: getModelsState,
    moduleDirectory: (subject) => resolveRequestedModuleDir(modulesDir(), subject),
    overridesChanged: (id) => id === undefined ? assembly?.refresh() : refreshModuleRuntime(id),
    rulesChanged: (id, generation) => refreshModuleRuntime(id, generation),
    scheduleRuleAdoption: (id, generation) => assembly?.adoptAtNextRequest(id, generation) ?? false,
    moduleGenerations: id => assembly?.moduleGenerations(id) ?? [],
    moduleInstalled: async (id) => {
      await assembly?.refresh(id)
    },
    capabilityChanged: (id) => id === undefined ? assembly?.refresh() : refreshModuleRuntime(id),
    moduleListChanged: () => assembly?.refresh(),
    schedulePublication: (id, reason) => {
      assembly?.schedule(reason === 'list' ? undefined : id)
    },
    publicationFailures: () => assembly?.publicationFailures() ?? [],
    ruleDiagnostics: () => assembly?.ruleDiagnostics() ?? emptyRuleDiagnostics(),
    warn: message => warn(ctx, message),
  })

  scheduleWebSurfaceRepair(ctx, (message) => warn(ctx, message))

  ctx.effect(() => ctx.on('llm/adapters-updated', () => invalidateModelCatalog(ctx)))

  const currentSource = (): PromptSettings => ({
    ...readConfig(),
    modelsAvailable: getModelsState().available,
  })

  registerTuiSettingsSection(ctx, settingsNs)

  const soulKnowledge = installSoulKnowledge(ctx)
registerTuiCommand(
  ctx,
  settingsNs,
  () => ({ ...currentSource(), enabledModules: enabledModuleIds(modulesDir()).filter((id) => moduleDirExists(modulesDir(), id)) }),
  getModelsState,
  () => listAdvertisedModels(ctx),
  (moduleId) => resolveRequestedModuleDir(modulesDir(), moduleId),
  async (moduleId, key, value) => {
    saveModuleParams(modulesDir(), moduleId, { [key]: value }, undefined)
    await refreshModuleRuntime(moduleId)
  },
  (id) => refreshModuleRuntime(id),
  soulKnowledge,
)

  let needsInitialApply = true
  const applyState = async (): Promise<void> => {
    const next = currentSource()
    const nextRuntime: RuntimeOptions = {
      modulesEnabled: next.modulesEnabled,
    }
    const modulesEnabledChanged = runtime.modulesEnabled !== nextRuntime.modulesEnabled
    if (!needsInitialApply && !modulesEnabledChanged) return
    needsInitialApply = false

    Object.assign(runtime, nextRuntime)
    await assembly?.refresh()
  }

  const moduleToolHost: ModuleToolHost = {
    root: modulesDir(),
    target: (exec, moduleId) => resolveModuleToolTarget(exec, modulesDir(), (sessionId) => assembly?.moduleIds(sessionId) ?? [], moduleId),
    rebuild: (id) => refreshModuleRuntime(id),
  }
  const sessionVariables = installSessionVariables(ctx)
  const soulRuntime = installSoulRuntime(ctx, moduleToolHost, id => assembly?.moduleIds(id) ?? [], sessionVariables, soulKnowledge)
  ctx.provide(toolServiceName('module-import-tools'), {
    mount: (scopeCtx: Context): (() => void) => registerModuleImportTools(scopeCtx, { ...moduleToolHost, rebuild: async id => { await assembly?.refresh(id) } }),
  })
  ctx.provide(toolServiceName('module-rule-tools'), {
    mount: (scopeCtx: Context): (() => void) => registerModuleRuleTools(scopeCtx, moduleToolHost),
  })
  ctx.provide(toolServiceName('module-file-tools'), {
    mount: (scopeCtx: Context): (() => void) => registerModuleFileTools(scopeCtx, moduleToolHost, soulKnowledge),
  })
  ctx.provide(toolServiceName('module-manifest-tools'), {
    mount: (scopeCtx: Context): (() => void) => registerModuleManifestTools(scopeCtx, moduleToolHost),
  })
  ctx.provide(toolServiceName('soul-ledger'), {
    mount: (scopeCtx: Context): (() => void) => {
      const ledger = registerSoulLedgerTools(scopeCtx, moduleToolHost, soulKnowledge)
      try {
        const state = registerSoulStateTools(scopeCtx, moduleToolHost, soulRuntime, sessionVariables, soulKnowledge)
        return () => { state(); ledger() }
      } catch (error) { ledger(); throw error }
    },
  })
  ctx.provide(DISCOVERY_SERVICE, createDiscoveryRegistry())
  ctx.provide(MANIFEST_CHECK_SERVICE, createManifestCheckReader(modulesDir()))
  ctx.provide(toolServiceName('module-variable-tools'), {
    mount: (scopeCtx: Context): (() => void) => registerModuleVariableTools(scopeCtx, moduleToolHost, sessionVariables),
  })

  void import(new URL('../engine/skill-search.mjs', import.meta.url).href)
    .then((mod: { apply?: (ctx: Context) => unknown, inject?: readonly string[] }) => {
      if (typeof mod.apply !== 'function') return
      ctx.inject(mod.inject ?? ['tools'], (skillCtx: Context) => {
        const dispose = (mod as { apply?: (ctx: Context, config?: unknown, options?: { agent?: unknown }) => unknown }).apply?.(skillCtx)
        if (typeof dispose === 'function') skillCtx.effect(() => dispose as () => void, 'skill-search')
      })
    })
    .catch((error: unknown) => {
      warn(ctx, `prompt-tool: skill-search 未挂载（skill_search/skill_load 不可用）：${error instanceof Error ? error.message : String(error)}`)
    })

  installPreStepCoordinator(ctx)

  const personaCapture = installPersonaCapture(ctx)
  ctx.effect(function* () {
    yield () => personaCapture.dispose()
    const agentsFiber = ctx.inject(['agents', MANIFEST_CHECK_SERVICE], (actx: Context) => {
      const mounted = createAgentAssembly(actx, {
        moduleRoot: modulesDir(),
        sessionVariables,
        enabledModules: source => runtime.modulesEnabled
          ? enabledModuleIds(modulesDir(), source)
          : [],
        personaCapture,
        warn: (message) => warn(ctx, message),
      })
      assembly = mounted
      actx.effect(() => () => {
        if (assembly === mounted) assembly = undefined
        return mounted.dispose()
      }, 'prompt-tool assembly')
      return mounted.settled()
    })
    yield () => agentsFiber.dispose()
  }, 'prompt-tool persona and assembly')

  const applyConfig = (): void => {
    settingsBridge.invalidateDescriptor()
    void applyState().catch((error) => warn(ctx, `prompt-tool: applyState failed: ${error instanceof Error ? error.message : String(error)}`))
  }
  applyConfig()
  ctx.effect(() => ctx.on('loader/volatile-update', applyConfig))

  ctx.inject(['settings'], (sctx: Context) => {
    sctx.effect(() => sctx.settings.configure({ auto: false }, ctx.fiber))
    sctx.effect(() => sctx.on('settings/document-updated', (ns) => {
      if (String(ns) === settingsNs) applyConfig()
    }), 'prompt-tool: follow settings documents')
    settingsBridge.invalidateDescriptor()
  })
}

export { Config } from './config.ts'
export { loadPromptTemplates } from './host/templates.ts'
export { writeModule } from './host/write-module.ts'
export { userModulesDir } from './host/module-dirs.ts'
