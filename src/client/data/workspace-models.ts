import type { ModelReasoningView } from '../../shared/bridge-contract.ts'
import type { PromptToolTranslate } from '../locales.ts'
import { bridgeCall } from './bridge-client.ts'
import { modelChoiceValue } from './model-choice.ts'
import { deepEqual } from './dirty-state.ts'

const MAX_REASONING_ENTRIES = 128

export function createWorkspaceModels(t: PromptToolTranslate, invalidate: () => void) {
  let disposed = false
  let pending: 'load' | 'refresh' | undefined
  let sequence = 0
  let catalogGeneration: string | undefined
  let modelCatalog: Record<string, string[]> = {}
  let modelReasoning: Record<string, ModelReasoningView> = {}
  const requested = new Map<string, symbol>()

  async function loadModels(): Promise<void> {
    if (disposed) return
    const token = ++sequence
    const forced = pending === 'refresh'
    pending = undefined
    const result = await bridgeCall(t, 'models', forced ? { refresh: true } : undefined)
    if (disposed || token !== sequence) return
    if (!result.ok) {
      if (forced) pending = 'refresh'
      catalogGeneration = undefined
      return
    }
    const generation = result.value.catalogGeneration
    if (!forced && generation && generation === catalogGeneration && deepEqual(modelCatalog, result.value.modelCatalog)) return
    catalogGeneration = generation
    modelCatalog = result.value.modelCatalog
    modelReasoning = {}
    requested.clear()
    invalidate()
  }

  function ensureModelReasoning(provider: string, model: string): void {
    if (disposed || !provider || !model) return
    const key = modelChoiceValue(provider, model)
    if (requested.has(key)) return
    if (requested.size >= MAX_REASONING_ENTRIES) {
      const oldest = requested.keys().next().value!
      requested.delete(oldest)
      const { [oldest]: _, ...remaining } = modelReasoning
      modelReasoning = remaining
      invalidate()
    }
    const token = Symbol()
    requested.set(key, token)
    void bridgeCall(t, 'modelReasoning', { provider, model }).then(result => {
      if (requested.get(key) !== token) return
      if (!result.ok || !result.value.reasoning.known) {
        requested.delete(key)
        catalogGeneration = undefined
        return
      }
      modelReasoning = { ...modelReasoning, [key]: result.value.reasoning }
      invalidate()
    })
  }

  return {
    loadModels,
    get refreshPending() { return pending !== undefined },
    request(catalog?: Record<string, string[]>) {
      if (!catalog || !deepEqual(modelCatalog, catalog)) pending ??= 'load'
    },
    reset() {
      pending = 'refresh'
      catalogGeneration = undefined
      sequence++
      if (!requested.size) return
      requested.clear()
      modelReasoning = {}
      invalidate()
    },
    snapshot: () => ({ modelCatalog, modelReasoning, loadModels, ensureModelReasoning }),
    dispose() { disposed = true; requested.clear() },
  }
}
