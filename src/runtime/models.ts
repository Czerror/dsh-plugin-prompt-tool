import { randomUUID } from 'node:crypto'
import { failureReason } from '../host/module-write.ts'
import { symbols, type Context } from '@deepseek-ai/cordis'
import type { BridgeValueMap, ModelReasoningView } from '../shared/bridge-contract.ts'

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

type ModelCatalog = Required<BridgeValueMap['models']>

interface ModelCache {
  expiresAt: number
  catalog?: ModelCatalog
  inflight?: Promise<ModelCatalog>
  reasoning: Map<string, Promise<ModelReasoningView | undefined>>
}

const catalogCaches = new WeakMap<object, ModelCache>()
const CATALOG_TTL_MS = 600_000
const MODEL_QUERY_TIMEOUT_MS = 1500
const REASONING_QUERY_TIMEOUT_MS = 1500
const REASONING_LIMIT = 128

function modelOwner(ctx: Context): object {
  const service = ctx.get('llm')
  return service ? Reflect.get(service, symbols.original) ?? service : ctx
}

function modelCache(ctx: Context): ModelCache {
  const key = modelOwner(ctx)
  const existing = catalogCaches.get(key)
  const now = Date.now()
  if (existing && existing.expiresAt > now) return existing
  const entry: ModelCache = { expiresAt: now + CATALOG_TTL_MS, reasoning: new Map() }
  catalogCaches.set(key, entry)
  return entry
}

export function invalidateModelCatalog(ctx: Context): void {
  catalogCaches.delete(modelOwner(ctx))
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

async function queryReasoning(ctx: Context, provider: string, model: string): Promise<ModelReasoningView | undefined> {
  try {
    const llm = ctx.get('llm')
    if (!llm?.resolveModelInfo) return undefined
    const info = await withModelTimeout(llm.resolveModelInfo(provider, model), REASONING_QUERY_TIMEOUT_MS)
    if (info) return reasoningViewOf(info.reasoning)
  } catch {}
  return undefined
}

export async function refreshModelReasoning(ctx: Context, provider: string, model: string): Promise<ModelReasoningView | undefined> {
  if (!provider || !model) return undefined
  const cache = modelCache(ctx)
  const key = `${provider}\u0000${model}`
  const pending = cache.reasoning.get(key)
  if (pending) return pending
  const query = queryReasoning(ctx, provider, model).then(view => {
    if (modelCache(ctx) !== cache) return refreshModelReasoning(ctx, provider, model)
    if (!view && cache.reasoning.get(key) === query) cache.reasoning.delete(key)
    return view
  })
  if (cache.reasoning.size >= REASONING_LIMIT) cache.reasoning.delete(cache.reasoning.keys().next().value!)
  cache.reasoning.set(key, query)
  return query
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
  return modelCache(ctx).catalog?.modelCatalog ?? {}
}

export async function listAdvertisedModels(ctx: Context): Promise<Record<string, string[]>> {
  return (await readModelCatalog(ctx)).modelCatalog
}

export async function readModelCatalog(ctx: Context): Promise<ModelCatalog> {
  const cache = modelCache(ctx)
  if (cache.catalog) return cache.catalog
  if (cache.inflight) return cache.inflight
  cache.inflight = refreshModelCatalog(ctx).then(modelCatalog => {
    if (modelCache(ctx) !== cache) return readModelCatalog(ctx)
    cache.catalog = { modelCatalog, catalogGeneration: randomUUID() }
    return cache.catalog
  }).finally(() => { cache.inflight = undefined })
  return cache.inflight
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
