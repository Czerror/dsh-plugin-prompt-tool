import type { Context } from '@deepseek-ai/cordis'
import { SESSION_ACTIVITIES_SERVICE } from '../../engine/service-names.mjs'
import { createBridgeRuntime, type BridgeDeps } from './bridge-runtime.ts'
import { registerDefinitions } from './routes/definitions.ts'
import { registerDiagnostics } from './routes/diagnostics.ts'
import { registerInstructions } from './routes/instructions.ts'
import { registerLifecycle } from './routes/lifecycle.ts'
import { registerMeta } from './routes/meta.ts'
import { registerParams } from './routes/params.ts'
import { registerSessionActivityRoutes } from './routes/session-activities.ts'
import { registerSettingsDomain } from './routes/settings.ts'
import { registerTemplates } from './routes/templates.ts'
import { registerTransfer } from './routes/transfer.ts'
import type { SessionActivitiesService } from './session-activities.ts'

export type { BridgeDeps }
export { mergeInstructionCards } from './bridge-runtime.ts'

export function registerSettingsBridge(
  ctx: Context,
  deps: BridgeDeps,
): { invalidateDescriptor: () => void } {
  const { ns } = deps
  const runtime = createBridgeRuntime({ ctx, deps, ns })

  ctx.inject(['settings', 'webServer'], (sctx: Context) => {
    sctx.effect(() => {
      const disposers = [
        runtime.attachSettingsScope(sctx),
        ...registerMeta(runtime),
        ...registerSettingsDomain(runtime),
        ...registerTemplates(runtime),
        ...registerInstructions(runtime),
        ...registerParams(runtime),
        ...registerDefinitions(runtime),
        ...registerTransfer(runtime),
        ...registerLifecycle(runtime),
      ]
      return () => {
        for (const dispose of disposers) dispose()
      }
    }, 'prompt-tool: settings bridge')
  })

  ctx.inject(['agents', 'tools', 'webServer'], (stx: Context) => {
    stx.effect(() => {
      runtime.attachAgentScope(stx)
      const disposers = registerDiagnostics(runtime)
      return () => {
        for (const dispose of disposers) dispose()
      }
    }, 'prompt-tool: tool surface')
  })

  ctx.inject(['webServer'], (wctx: Context) => {
    wctx.effect(() => {
      const disposers = registerSessionActivityRoutes(wctx, {
        sessionActivities: () =>
          ((wctx as { get?: (name: string) => unknown }).get?.(SESSION_ACTIVITIES_SERVICE) as SessionActivitiesService | undefined)
          ?? ((ctx as { get?: (name: string) => unknown }).get?.(SESSION_ACTIVITIES_SERVICE) as SessionActivitiesService | undefined),
      })
      return () => {
        for (const dispose of disposers) dispose()
      }
    }, 'prompt-tool: session activities bridge')
  })

  return { invalidateDescriptor: () => runtime.descriptor.invalidate() }
}
