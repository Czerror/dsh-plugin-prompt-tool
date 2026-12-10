import type { Context } from '@deepseek-ai/cordis'
import { createBridgeRuntime, type BridgeDeps } from './bridge-runtime.ts'
import { registerDefinitions } from './routes/definitions.ts'
import { registerDiagnostics } from './routes/diagnostics.ts'
import { registerInstructions } from './routes/instructions.ts'
import { registerLifecycle } from './routes/lifecycle.ts'
import { registerMeta } from './routes/meta.ts'
import { registerParams } from './routes/params.ts'
import { registerSettingsDomain } from './routes/settings.ts'
import { registerTemplates } from './routes/templates.ts'
import { registerTransfer } from './routes/transfer.ts'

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

  return { invalidateDescriptor: () => runtime.descriptor.invalidate() }
}
