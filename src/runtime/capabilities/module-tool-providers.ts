import type { Context } from '@deepseek-ai/cordis'
import type { ModuleToolHost } from '../module-tool-target.ts'
import { installModuleStorage } from '../module-storage.ts'
import { installMemoryRuntime } from '../memory-runtime.ts'
import { toolServiceName } from '../../engine/service-names.ts'
import { capabilityDefinition } from '../../shared/capabilities/catalog.ts'
import { registerModuleImportTools } from '../module-import-tools.ts'
import { registerModuleRuleTools } from '../module-rule-tools.ts'
import { registerModuleFileTools } from '../module-file-tools.ts'
import { registerModuleManifestTools } from '../module-manifest-tools.ts'
import { registerManageVariablesTool } from '../manage-variables.ts'
import { registerMemoryLedgerTools } from '../memory-ledger-tools.ts'
import { registerManageMemoryTool } from '../manage-memory.ts'

type ToolFactory = (scope: Context) => () => void

export function installModuleCapabilities(ctx: Context, host: ModuleToolHost, moduleIds: (id: string) => readonly string[]) {
  const { knowledge, sessions } = installModuleStorage(ctx)
  const memory = installMemoryRuntime(ctx, host, moduleIds, sessions, knowledge)
  const factories: Record<string, ToolFactory> = {
    'plugin.module-import': scope => registerModuleImportTools(scope, host),
    'plugin.module-rules': scope => registerModuleRuleTools(scope, host),
    'plugin.module-files': scope => registerModuleFileTools(scope, host),
    'plugin.module-manifest': scope => registerModuleManifestTools(scope, host),
    'plugin.module-variables': scope => registerManageVariablesTool(scope, host, sessions),
    'plugin.module-memory': scope => {
      const ledger = registerMemoryLedgerTools(scope, host, knowledge)
      try {
        const state = registerManageMemoryTool(scope, host, memory, knowledge)
        return () => { state(); ledger() }
      } catch (error) {
        ledger()
        throw error
      }
    },
  }

  for (const [use, mount] of Object.entries(factories)) {
    const definition = capabilityDefinition(use)
    ctx.provide(toolServiceName(definition.legacy!), { mount })
  }
  return { knowledge, sessionVariables: sessions }
}
