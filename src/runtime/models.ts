import { symbols, type Context } from '@deepseek-ai/cordis'
import { failureReason } from '../host/module-write.ts'

export interface ModelDetection {
  available: boolean
  providers: string[]
  error?: string
}

export function detectModels(ctx: Context): ModelDetection {
  try {
    const providers = ctx.llm.listProviders().map(provider => provider.id)
    return providers.length
      ? { available: true, providers }
      : { available: false, providers, error: 'llm 服务未返回任何 provider' }
  } catch (error) {
    return { available: false, providers: [], error: failureReason(error) }
  }
}

type ModelCatalog = Record<string, string[]>

const catalogCaches = new WeakMap<object, { expiresAt: number; catalog: Promise<ModelCatalog> }>()
const CATALOG_TTL_MS = 600_000
const MODEL_QUERY_TIMEOUT_MS = 1500

function modelOwner(ctx: Context): object {
  const service = ctx.get('llm')
  return service ? Reflect.get(service, symbols.original) ?? service : ctx
}

export function invalidateModelCatalog(ctx: Context): void {
  catalogCaches.delete(modelOwner(ctx))
}

export async function listAdvertisedModels(ctx: Context): Promise<ModelCatalog> {
  const owner = modelOwner(ctx)
  const cached = catalogCaches.get(owner)
  if (cached && cached.expiresAt > Date.now()) return cached.catalog
  const catalog: Promise<ModelCatalog> = refreshModelCatalog(ctx).then(models =>
    catalogCaches.get(modelOwner(ctx))?.catalog === catalog ? models : listAdvertisedModels(ctx),
  ).catch((error: unknown) => {
    if (catalogCaches.get(owner)?.catalog === catalog) catalogCaches.delete(owner)
    throw error
  })
  catalogCaches.set(owner, { expiresAt: Date.now() + CATALOG_TTL_MS, catalog })
  return catalog
}

async function refreshModelCatalog(ctx: Context): Promise<ModelCatalog> {
  const catalog: ModelCatalog = {}
  const llm = ctx.get('llm')
  if (!llm) return catalog
  const timeout = new Promise<undefined>(resolve => {
    AbortSignal.timeout(MODEL_QUERY_TIMEOUT_MS).addEventListener('abort', () => resolve(undefined), { once: true })
  })
  await Promise.all(llm.listProviders().map(async ({ id }) => {
    try {
      const models = await Promise.race([llm.listModels(id), timeout])
      if (models?.length) catalog[id] = models.map(model => model.id)
    } catch {
      // One unavailable provider must not hide the others in TUI status.
    }
  }))
  return catalog
}
