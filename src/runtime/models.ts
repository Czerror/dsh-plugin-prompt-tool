import { failureReason } from '../host/module-write.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { ModelReasoningView } from '../shared/bridge-contract.ts'

export interface ModelDetection {
  available: boolean
  providers: string[]
  error?: string
}

export function detectModels(ctx: Context): ModelDetection {
  const empty = { available: false, providers: [] }
  try {
    const llm = ctx.get('llm')
    if (llm === undefined) return { ...empty, error: 'ctx.get("llm") 返回 undefined' }
    const live = llm.listProviders?.() ?? []
    const liveNames = new Set<string>()
    for (const provider of live) {
      const id = typeof provider.id === 'string' ? provider.id : String(provider.id ?? '')
      liveNames.add(id || provider.name || '(unnamed)')
    }
    return {
      available: liveNames.size > 0,
      providers: [...liveNames],
      ...(live.length === 0 ? { error: 'llm 服务未返回任何 provider' } : {}),
    }
  } catch (error) {
    return { ...empty, error: failureReason(error) }
  }
}

interface CatalogEntry {
  at: number
  value: Record<string, string[]>
  inflight?: Promise<Record<string, string[]>>
  generation: number
}

const catalogCaches = new WeakMap<object, CatalogEntry>()
const CATALOG_TTL_MS = 600_000
const MODEL_QUERY_TIMEOUT_MS = 1500
const REASONING_QUERY_TIMEOUT_MS = 1500

const reasoningCache = new WeakMap<object, Map<string, ModelReasoningView | undefined>>()
const reasoningInflight = new WeakMap<object, Map<string, Promise<ModelReasoningView | undefined>>>()

const reasoningKey = (provider: string, model: string): string => `${provider}\u0000${model}`

function reasoningStore(ctx: Context): Map<string, ModelReasoningView | undefined> {
  const key = ctx as unknown as object
  const existing = reasoningCache.get(key)
  if (existing !== undefined) return existing
  const created = new Map<string, ModelReasoningView | undefined>()
  reasoningCache.set(key, created)
  return created
}

function reasoningInflightStore(ctx: Context): Map<string, Promise<ModelReasoningView | undefined>> {
  const key = ctx as unknown as object
  const existing = reasoningInflight.get(key)
  if (existing !== undefined) return existing
  const created = new Map<string, Promise<ModelReasoningView | undefined>>()
  reasoningInflight.set(key, created)
  return created
}

function reasoningViewOf(value: unknown): ModelReasoningView {
  if (value === null || value === undefined || typeof value !== 'object') return { known: true, efforts: [] }
  const record = value as { efforts?: unknown; defaultEffort?: unknown }
  const efforts: ModelReasoningView['efforts'] = []
  if (Array.isArray(record.efforts)) {
    for (const entry of record.efforts) {
      if (entry === null || typeof entry !== 'object') continue
      const effort = entry as { id?: unknown; name?: unknown; description?: unknown }
      if (typeof effort.id !== 'string' || effort.id.length === 0) continue
      efforts.push({
        id: effort.id,
        name: typeof effort.name === 'string' && effort.name.length > 0 ? effort.name : effort.id,
        ...(typeof effort.description === 'string' && effort.description.length > 0 ? { description: effort.description } : {}),
      })
    }
  }
  const defaultEffort = typeof record.defaultEffort === 'string' && record.defaultEffort.length > 0 ? record.defaultEffort : undefined
  return { known: true, efforts, ...(defaultEffort === undefined ? {} : { defaultEffort }) }
}

export async function refreshModelReasoning(ctx: Context, provider: string, model: string): Promise<ModelReasoningView | undefined> {
  if (provider.length === 0 || model.length === 0) return undefined
  const key = reasoningKey(provider, model)
  const cache = reasoningStore(ctx)
  const cached = cache.get(key)
  if (cached !== undefined) return cached
  const inflight = reasoningInflightStore(ctx)
  const pending = inflight.get(key)
  if (pending !== undefined) return pending
  const query = (async (): Promise<ModelReasoningView | undefined> => {
    try {
      const llm = ctx.get('llm')
      if (llm?.resolveModelInfo === undefined) return undefined
      const resolveModelInfo = llm.resolveModelInfo.bind(llm)
      const resolved = await withModelTimeout(resolveModelInfo(provider, model), REASONING_QUERY_TIMEOUT_MS)
      if (resolved === undefined) return undefined
      const view = reasoningViewOf(resolved.reasoning)
      cache.set(key, view)
      return view
    } catch {
      return undefined
    } finally {
      inflight.delete(key)
    }
  })()
  inflight.set(key, query)
  return query
}

function clearReasoningCache(ctx: Context): void {
  const key = ctx as unknown as object
  reasoningCache.get(key)?.clear()
  reasoningInflight.get(key)?.clear()
}

export function invalidateModelCatalog(ctx: Context): void {
  const key = ctx as unknown as object
  const entry = catalogCaches.get(key)
  if (entry === undefined) return
  entry.generation += 1
  entry.at = 0
  entry.value = {}
  entry.inflight = undefined
  clearReasoningCache(ctx)
}

function catalogEntry(ctx: Context): CatalogEntry {
  const key = ctx as unknown as object
  const existing = catalogCaches.get(key)
  if (existing !== undefined) return existing
  const created: CatalogEntry = { at: 0, value: {}, generation: 0 }
  catalogCaches.set(key, created)
  return created
}

function freshCatalog(entry: CatalogEntry, now: number): Record<string, string[]> | undefined {
  return entry.at > 0 && now - entry.at < CATALOG_TTL_MS ? entry.value : undefined
}

function withModelTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  const signal = AbortSignal.timeout(ms)
  return Promise.race([
    promise,
    new Promise<undefined>((resolve) => {
      if (signal.aborted) {
        resolve(undefined)
        return
      }
      signal.addEventListener('abort', () => resolve(undefined), { once: true })
    }),
  ])
}

export function peekModelCatalog(ctx: Context): Record<string, string[]> {
  return freshCatalog(catalogEntry(ctx), Date.now()) ?? {}
}

export async function listAdvertisedModels(ctx: Context): Promise<Record<string, string[]>> {
  const entry = catalogEntry(ctx)
  const cached = freshCatalog(entry, Date.now())
  if (cached !== undefined) return cached
  if (entry.inflight !== undefined) return entry.inflight
  const generation = entry.generation
  const refresh = refreshModelCatalog(ctx).then((catalog) => {
    if (entry.generation === generation) {
      entry.at = Date.now()
      entry.value = catalog
    }
    entry.inflight = undefined
    return entry.value
  }, (error: unknown) => {
    entry.inflight = undefined
    throw error
  })
  entry.inflight = refresh
  return refresh
}

async function refreshModelCatalog(ctx: Context): Promise<Record<string, string[]>> {
  const catalog: Record<string, string[]> = {}
  const llm = ctx.get('llm')
  if (llm?.listProviders === undefined || llm.listModels === undefined) return catalog
  const listModels = llm.listModels.bind(llm)
  const liveProviders = (llm.listProviders() ?? [])
    .map((entry) => (typeof entry?.id === 'string' && entry.id.length > 0 ? entry.id : (typeof entry?.name === 'string' ? entry.name : '')))
    .filter((id) => id.length > 0)
  await Promise.all(liveProviders.map(async (provider) => {
    try {
      const models = await withModelTimeout(listModels(provider), MODEL_QUERY_TIMEOUT_MS)
      if (!Array.isArray(models)) return
      const ids = models
        .map((entry) => (typeof entry?.id === 'string' && entry.id.length > 0 ? entry.id : (typeof entry?.name === 'string' ? entry.name : '')))
        .filter((id) => id.length > 0)
      if (ids.length > 0) catalog[provider] = ids
    } catch {
    }
  }))
  return catalog
}
