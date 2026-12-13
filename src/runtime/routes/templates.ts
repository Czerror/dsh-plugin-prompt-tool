import { failureReason } from '../../host/module-write.ts'
import { loadPromptTemplates, loadToolTemplates } from '../../host/templates.ts'
import { BRIDGE_ENDPOINTS } from '../../shared/bridge-contract.ts'
import type { BridgeRuntime } from '../bridge-runtime.ts'

type TemplatesRuntime = Pick<BridgeRuntime, 'register'>

export function registerTemplates(runtime: TemplatesRuntime): Array<() => void> {
  return [
    runtime.register(BRIDGE_ENDPOINTS.templates, { body: 'none', handle: async (tx) => {
      try {
        const templates = loadPromptTemplates()
        const toolTemplates = loadToolTemplates()
        tx.write(200, { ok: true, value: { templates, toolTemplates } })
      } catch (error) {
        const message = failureReason(error)
        tx.write(500, { ok: false, code: 'templates-unavailable', message })
      }
    } }),
  ]
}
