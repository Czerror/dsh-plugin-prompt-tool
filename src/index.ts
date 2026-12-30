import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { saveModuleParams } from './host/write-module.ts'
import { scheduleWebSurfaceRepair } from './web-surface.ts'
import { detectModels, invalidateModelCatalog, listAdvertisedModels } from './runtime/models.ts'
import type { ModelDetection } from './runtime/models.ts'
import { registerSettingsBridge } from './runtime/settings-bridge.ts'
import { createClientHooks } from './runtime/client-hooks.ts'
import { installSessionActivities } from './runtime/session-activities.ts'
import { installRuleActivities } from './runtime/rule-activities.ts'
import { installModuleCapabilities } from './runtime/capabilities/module-tool-providers.ts'
import { installPreStepCoordinator } from './runtime/pre-step-coordinator.ts'
import { installPersonaCapture } from './runtime/persona-registration.ts'
import { registerTuiCommand } from './runtime/tui.ts'
import { ensureModuleSeed } from './host/module-catalog.ts'
import { moduleDirExists } from './host/module-dirs.ts'
import { modulesDir } from './host/paths.ts'
import { enabledModuleIds, resolveRequestedModuleDir } from './host/config-store.ts'
import { ensureSkillSeed } from './host/skill-seed.ts'
import { createAgentAssembly } from './runtime/agent-assembly.ts'
import { installRegistryRoots } from './engine/tool-registry-root.ts'
import { installMcpToolOwners } from './engine/mcp-tool-owners.ts'
import type { AgentAssemblyRuntime } from './runtime/agent-assembly.ts'
import { emptyRuleDiagnostics } from './runtime/rule-diagnostics.ts'
import { resolveModuleToolTarget } from './runtime/module-tool-target.ts'
import { createManifestCheckReader } from './host/module-manifest-check.ts'
import type { ModuleToolHost } from './runtime/module-tool-target.ts'
import { DISCOVERY_SERVICE, MANIFEST_CHECK_SERVICE, SESSION_ACTIVITIES_SERVICE } from './engine/service-names.ts'
import { createDiscoveryRegistry } from './engine/discovery.ts'
import { installOfficialToolLimitOwners } from './engine/official-tool-limit-owners.ts'

export const name = 'prompt-tool'
export const inject = ['commands', 'llm']

function warn(ctx: Context, message: string): void {
  try {
    ctx.logger?.warn(message)
  } catch {
  }
}

export function apply(ctx: Context): void {
  ctx.effect(() => installRegistryRoots(ctx))
  ctx.effect(() => installMcpToolOwners(ctx))
  ctx.effect(() => installOfficialToolLimitOwners(ctx))
  ensureModuleSeed(modulesDir(), message => warn(ctx, message))
  ensureSkillSeed()
  let assembly: AgentAssemblyRuntime | undefined
  const getModelsState = (): ModelDetection => detectModels(ctx)
  const refreshModuleRuntime = async (id?: string, generation?: string): Promise<void> => {
    if (id === undefined) await assembly?.refresh()
    else await assembly?.refreshModule(id, generation)
  }

  const sessionActivities = installSessionActivities(ctx)
  ctx.provide(SESSION_ACTIVITIES_SERVICE, sessionActivities)
  installPreStepCoordinator(ctx)

  const moduleToolHost: ModuleToolHost = {
    root: modulesDir(),
    target: (exec, moduleId) => resolveModuleToolTarget(exec, modulesDir(), (sessionId) => assembly?.moduleIds(sessionId) ?? [], moduleId),
    rebuild: refreshModuleRuntime,
  }
  const { knowledge, sessionVariables } = installModuleCapabilities(ctx, moduleToolHost, id => assembly?.moduleIds(id) ?? [])
  installRuleActivities(ctx, moduleToolHost.root, sessionActivities, id => assembly?.moduleIds(id) ?? [], sessionVariables)
  const clientHooks = createClientHooks()
  registerSettingsBridge(ctx, {
    clientHooks, knowledge,
    models: getModelsState,
    moduleDirectory: (subject) => resolveRequestedModuleDir(modulesDir(), subject),
    overridesChanged: refreshModuleRuntime,
    rulesChanged: refreshModuleRuntime,
    scheduleRuleAdoption: (id, generation) => assembly?.adoptAtNextRequest(id, generation) ?? false,
    moduleGenerations: id => assembly?.moduleGenerations(id) ?? [],
    capabilityStatus: id => assembly?.capabilityStatus(id) ?? [],
    moduleInstalled: refreshModuleRuntime,
    capabilityChanged: refreshModuleRuntime,
    moduleListChanged: refreshModuleRuntime,
    schedulePublication: (id, reason) => {
      assembly?.schedule(reason === 'list' ? undefined : id)
    },
    publicationFailures: id => assembly?.publicationFailures(id) ?? [],
    ruleDiagnostics: () => assembly?.ruleDiagnostics() ?? emptyRuleDiagnostics(),
    warn: message => warn(ctx, message),
  })

  scheduleWebSurfaceRepair(ctx, (message) => warn(ctx, message))

  ctx.effect(() => ctx.on('llm/adapters-updated', () => invalidateModelCatalog(ctx)))

  registerTuiCommand(
    ctx,
    () => enabledModuleIds(modulesDir()).filter(id => moduleDirExists(modulesDir(), id)),
    getModelsState,
    () => listAdvertisedModels(ctx),
    moduleId => resolveRequestedModuleDir(modulesDir(), moduleId),
    async (moduleId, key, value) => {
      saveModuleParams(modulesDir(), moduleId, { [key]: value })
      await refreshModuleRuntime(moduleId)
    },
    refreshModuleRuntime,
    knowledge,
  )

  ctx.provide(DISCOVERY_SERVICE, createDiscoveryRegistry())
  ctx.provide(MANIFEST_CHECK_SERVICE, createManifestCheckReader(modulesDir()))

  const personaCapture = installPersonaCapture(ctx)
  ctx.effect(function* () {
    yield () => personaCapture.dispose()
    const agentsFiber = ctx.inject(['agents', MANIFEST_CHECK_SERVICE], (actx: Context) => {
      const mounted = createAgentAssembly(actx, {
        moduleRoot: modulesDir(),
        clientHooks, sessionVariables,
        enabledModules: source => enabledModuleIds(modulesDir(), source),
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

  ctx.inject(['settings'], (sctx: Context) => {
    sctx.effect(() => sctx.settings.configure({ auto: false }, ctx.fiber))
  })
}

export { Config } from './config.ts'
export { loadPromptTemplates } from './host/templates.ts'
export { writeModule } from './host/write-module.ts'
export { userModulesDir } from './host/module-dirs.ts'
export { CAPABILITY_CATALOG, parseCapabilities, type CapabilityDeclaration, type CapabilityDefinition } from './shared/capabilities/catalog.ts'
export { ENGINE_PARAM_DEFINITIONS as SETTING_DEFINITIONS } from './shared/capabilities/setting-definitions.ts'
