import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import { join } from 'node:path'
import { SESSION_ACTIVITIES_SERVICE } from '../engine/service-names.ts'
import { createAssetSources } from '../host/asset-sources.ts'
import { RuleEditSession } from '../host/module-edit-session.ts'
import { storageRoot } from '../host/paths.ts'
import { createBridgeRuntime, type BridgeDeps } from './bridge-runtime.ts'
import { mountBridgeRoutes } from './bridge-routes.ts'
import { definitionsRoutes } from './routes/definitions.ts'
import { diagnosticsRoutes } from './routes/diagnostics.ts'
import { instructionsRoutes } from './routes/instructions.ts'
import { lifecycleRoutes } from './routes/lifecycle.ts'
import { resourceRoutes } from './routes/resources.ts'
import { metaRoutes } from './routes/meta.ts'
import { paramsRoutes } from './routes/params.ts'
import { sessionActivityRoutes } from './routes/session-activities.ts'
import { systemSectionRoutes } from './routes/system-sections.ts'
import { memoryKnowledgeRoutes } from './routes/memory-knowledge.ts'
import { transferRoutes } from './routes/transfer.ts'
import type { SessionActivitiesService } from './session-activities.ts'

export function mountSettingsRoutes(scope: Context, state: ReturnType<typeof createBridgeRuntime>) {
  return mountBridgeRoutes(scope, state.deps, resources => {
    const assetSources = createAssetSources(join(storageRoot(), 'uploads'))
    resources.defer(assetSources.dispose)
    const runtime = { ...state, scope, assetSources, ruleEdits: new RuleEditSession() }
    return {
      ...metaRoutes(runtime),
      ...instructionsRoutes(runtime),
      ...paramsRoutes(runtime),
      ...memoryKnowledgeRoutes(runtime),
      ...definitionsRoutes(runtime),
      ...transferRoutes(runtime),
      ...lifecycleRoutes(runtime),
      ...resourceRoutes(runtime),
    }
  })
}

export function registerSettingsBridge(ctx: Context, deps: BridgeDeps): void {
  const state = createBridgeRuntime(deps)
  ctx.inject(['settings', 'webServer'], scope => {
    scope.effect(() => mountSettingsRoutes(scope, state), 'prompt-tool: settings bridge')
  })
  ctx.inject(['agents', 'tools', 'webServer'], scope => {
    scope.effect(() => mountBridgeRoutes(scope, deps, () => diagnosticsRoutes({ scope, deps })), 'prompt-tool: tool surface')
  })
  ctx.inject(['systemPrompt', 'webServer'], scope => {
    scope.effect(() => mountBridgeRoutes(scope, deps, () => systemSectionRoutes(scope)), 'prompt-tool: system sections')
  })
  ctx.inject(['webServer'], scope => {
    scope.effect(() => mountBridgeRoutes(scope, deps, resources => sessionActivityRoutes(resources, () =>
      (scope.get?.(SESSION_ACTIVITIES_SERVICE) ?? ctx.get?.(SESSION_ACTIVITIES_SERVICE)) as SessionActivitiesService | undefined,
      deps.clientHooks,
    )), 'prompt-tool: session activities bridge')
  })
}
