import type { Context } from '@deepseek-ai/cordis'
import type { ModuleToolHost } from '../../host/module-tool-target.ts'
import { installSessionVariables } from '../session-variables.ts'
import { installSoulKnowledge } from '../soul-knowledge.ts'
import { installSoulRuntime } from '../soul-runtime.ts'
import { toolServiceName } from '../../../engine/service-names.mjs'
import { capabilityDefinition } from '../../shared/capabilities/catalog.ts'
import { registerModuleImportTools } from '../module-import-tools.ts'
import { registerModuleRuleTools } from '../module-rule-tools.ts'
import { registerModuleFileTools } from '../module-file-tools.ts'
import { registerModuleManifestTools } from '../module-manifest-tools.ts'
import { registerModuleVariableTools } from '../module-variable-tools.ts'
import { registerSoulLedgerTools } from '../soul-ledger-tools.ts'
import { registerSoulStateTools } from '../soul-state-tools.ts'

type ToolFactory = (scope: Context) => () => void

export function installModuleCapabilities(ctx: Context, host: ModuleToolHost, moduleIds: (id: string) => readonly string[]) {
  const knowledge = installSoulKnowledge(ctx)
  const sessions = installSessionVariables(ctx)
  const soul = installSoulRuntime(ctx, host, moduleIds, sessions, knowledge)
  const factories: Record<string, ToolFactory> = {
    'plugin.module-import': scope => registerModuleImportTools(scope, host),
    'plugin.module-rules': scope => registerModuleRuleTools(scope, host),
    'plugin.module-files': scope => registerModuleFileTools(scope, host, knowledge),
    'plugin.module-manifest': scope => registerModuleManifestTools(scope, host),
    'plugin.module-variables': scope => registerModuleVariableTools(scope, host, sessions),
    'plugin.soul-ledger': scope => {
      const ledger = registerSoulLedgerTools(scope, host, knowledge)
      try {
        const state = registerSoulStateTools(scope, host, soul, sessions, knowledge)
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
