import type { ModelReasoningView } from '../../shared/bridge-contract.ts'
import type { PromptToolTranslate } from '../locales.ts'
import { bridgeCall } from './bridge-client.ts'
import { modelChoiceValue } from './model-choice.ts'
import { deepEqual } from './dirty-state.ts'

const MAX_REASONING_ENTRIES = 128
const REASONING_TTL_MS = 600_000

export function createWorkspaceModels(t: PromptToolTranslate, invalidate: () => void) {
  let disposed = false
  let refresh = false
  let sequence = 0
  let loading = false
  let expires = 0
  let modelCatalog: Record<string, string[]> = {}
  let modelReasoning: Record<string, ModelReasoningView> = {}
  const requested = new Map<string, symbol>()

  async function loadModels(): Promise<void> {
    if (disposed || loading && !refresh) return
    const token = ++sequence
    const forced = refresh
    loading = true
    refresh = false
    const result = await bridgeCall(t, 'models', forced ? { refresh: true } : undefined)
    if (disposed || token !== sequence) return
    loading = false
    if (!result.ok) { refresh = forced; return }
    if (!forced && Date.now() < expires && deepEqual(modelCatalog, result.value.modelCatalog)) return
    modelCatalog = result.value.modelCatalog
    modelReasoning = {}
    requested.clear()
    expires = Date.now() + REASONING_TTL_MS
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
        expires = 0
        return
      }
      modelReasoning = { ...modelReasoning, [key]: result.value.reasoning }
      invalidate()
    })
  }

  return {
    loadModels,
    get refreshPending() { return refresh },
    reset() {
      refresh = true
      sequence++
      loading = false
      requested.clear()
      modelReasoning = {}
      invalidate()
    },
    checkCatalog(catalog: Record<string, string[]>) { if (!deepEqual(modelCatalog, catalog)) void loadModels() },
    snapshot: () => ({ modelCatalog, modelReasoning, loadModels, ensureModelReasoning }),
    dispose() { disposed = true; requested.clear() },
  }
}
