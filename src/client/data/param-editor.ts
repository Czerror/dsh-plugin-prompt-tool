import { bridgeCall } from './bridge-client.ts'
import { paramsDirty, type ParamEntry } from './workspace-drafts.ts'
import { buildParamOverrides, EMPTY_PARAMS, paramSnapshot, readParamOverridesPatch, type ParamSnapshot } from './param-overrides.ts'
import type { DraftsPort, ParamsPort } from './store-ports.ts'
import type { SerialTaskQueue } from './save-queue.ts'
import type { PromptToolTranslate } from '../locales.ts'
import { acceptPublication, refreshOnly, mergeDraft } from './resource-track.ts'

export interface ParamEditorDependencies {
  entries: Map<string, ParamEntry>
  t: PromptToolTranslate
  mountEditor: DraftsPort['mountEditor']
  isPresent: (moduleId: string) => boolean
  declares: (moduleId: string) => boolean
  canEdit: (moduleId: string) => boolean
  hasRawDraft: (moduleId: string) => boolean
  enqueue: SerialTaskQueue['enqueue']
  changed: () => void
  edited: () => void
  showNotice: (kind: 'ok' | 'error', message: string) => void
  refresh: (moduleId?: string) => Promise<void>
}

interface ParamEditor extends ParamsPort {
  applyGlobal: (patch: Record<string, unknown>) => void
  invalidateModules: (mounted: ReadonlyMap<object, unknown>) => void
  reloadModules: () => void
  refreshModules: () => void
}

function acceptParams(entry: ParamEntry, incoming: ParamSnapshot) {
  entry.values = mergeDraft(entry.values, entry.baseline, incoming)
  entry.baseline = incoming
  entry.loaded = true
}

const emptyEntry = (): ParamEntry => ({ values: { ...EMPTY_PARAMS }, baseline: { ...EMPTY_PARAMS }, loaded: false, pending: 0 })

export function createParamEditor(deps: ParamEditorDependencies): ParamEditor {
  const { t, entries } = deps
  const reading = new Map<ParamEntry, symbol>()
  const canRefresh = (entry: ParamEntry, id: string) =>
    !paramsDirty(entry) && !entry.publicationPending && !deps.hasRawDraft(id)
  const global = emptyEntry()
  const entryOf = (moduleId: string): ParamEntry => {
    const retained = entries.get(moduleId)
    if (retained !== undefined) return retained
    const created = emptyEntry()
    entries.set(moduleId, created)
    return created
  }

  const read = async (moduleId?: string): Promise<void> => {
    const entry = moduleId === undefined ? global : entryOf(moduleId)
    if (moduleId !== undefined && !deps.declares(moduleId)) { entry.loaded = true; return }
    if (reading.has(entry)) return
    const token = Symbol()
    reading.set(entry, token)
    const baseline = entry.baseline
    try {
      const result = await bridgeCall(t, 'paramOverrides', {}, moduleId)
      if (reading.get(entry) !== token || entry.pending || entry.baseline !== baseline) return
      if (moduleId !== undefined && (!deps.isPresent(moduleId) || entries.get(moduleId) !== entry || !deps.declares(moduleId))) return
      if (!result.ok) {
        const reason = result.message ?? t('store.bridgeUnavailable')
        deps.showNotice('error', moduleId === undefined ? t('store.readFailed', { reason }) : t('param.readFailed', { moduleId, reason }))
        return
      }
      acceptParams(entry, paramSnapshot(readParamOverridesPatch(result.value.effective ?? result.value.overrides ?? {})))
      deps.changed()
    } finally { if (reading.get(entry) === token) reading.delete(entry) }
  }

  const persist = async (target: { scope: 'global' } | { scope: 'module'; moduleId: string }, key: keyof ParamSnapshot): Promise<void> => {
    if (target.scope === 'module' && !deps.canEdit(target.moduleId)) { deps.showNotice('error', t('store.noSubject')); return }
    const entry = target.scope === 'global' ? global : entryOf(target.moduleId)
    if (!entry.loaded) { deps.showNotice('error', t('store.modulePending')); return }
    const submitted = entry.values
    entry.pending++
    await deps.enqueue(async () => {
      try {
        const next = { ...entry.baseline, [key]: submitted[key] }
        const overrides = buildParamOverrides(next, entry.baseline)
        if (!Object.keys(overrides).length) return
        const result = await (target.scope === 'global'
          ? bridgeCall(t, 'paramOverrides', { overrides })
          : bridgeCall(t, 'paramOverrides', { overrides, expectedModuleId: target.moduleId }, target.moduleId))
        if (!result.ok) {
          if (entry.values[key] === submitted[key]) deps.showNotice('error', t('param.saveFailed', { reason: result.message ?? t('store.bridgeUnavailable') }))
          return
        }
        entry.baseline = next
        acceptPublication(entry, result.value)
        deps.changed()
      } finally { entry.pending-- }
      if (target.scope === 'global') {
        if (entry.values === submitted && !entry.pending) await deps.refresh()
      } else {
        await deps.refresh(target.moduleId)
        if (entry.pending) return
        reading.delete(entry)
        void read(target.moduleId)
      }
    })
  }

  const publicationOf = (scope: 'module' | 'global', moduleId?: string): { pending: boolean; error?: string } => {
    const entry = scope === 'global' ? global : entryOf(moduleId ?? '')
    return { pending: entry.publicationPending === true, ...(entry.publicationError === undefined ? {} : { error: entry.publicationError }) }
  }
  const retryParamPublication = async (scope: 'module' | 'global', moduleId?: string): Promise<void> => {
    if (scope === 'module' && (moduleId === undefined || !deps.canEdit(moduleId))) {
      deps.showNotice('error', t('store.noSubject'))
      return
    }
    const entry = scope === 'global' ? global : entryOf(moduleId ?? '')
    await deps.enqueue(async () => {
      if (!entry.publicationPending) return
      const result = scope === 'global'
        ? await bridgeCall(t, 'paramOverrides', { refreshOnly: true })
        : await bridgeCall(t, 'paramOverrides', refreshOnly(moduleId!), moduleId)
      if (!result.ok) {
        deps.showNotice('error', t('param.publishFailed', { reason: result.message ?? t('store.bridgeUnavailable') }))
        return
      }
      const publication = acceptPublication(entry, result.value)
      deps.showNotice(publication.pending ? 'error' : 'ok', publication.error ?? t(publication.pending ? 'publication.pending' : 'publication.done'))
      deps.changed()
    })
  }
  return {
    moduleParamsOf: moduleId => entryOf(moduleId).values,
    openParams: moduleId => {
      const entry = moduleId === undefined ? global : entryOf(moduleId)
      if (!entry.loaded && moduleId !== undefined) void read(moduleId)
      return deps.mountEditor(entry, () => {
        if (canRefresh(entry, moduleId ?? 'global')) void read(moduleId)
      })
    },
    setModuleParam: (moduleId, key, value) => {
      const entry = entryOf(moduleId)
      entry.values = { ...entry.values, [key]: value } as ParamSnapshot
      deps.edited()
    },
    persistParamOverrides: (moduleId, key) => persist({ scope: 'module', moduleId }, key),
    get globalParams() { return global.values },
    get globalParamsLoaded() { return global.loaded },
    setGlobalParam: (key, value) => {
      global.values = { ...global.values, [key]: value } as ParamSnapshot
      deps.edited()
    },
    persistGlobalParams: key => persist({ scope: 'global' }, key),
    publicationOf,
    retryParamPublication,
    applyGlobal: patch => {
      acceptParams(global, paramSnapshot(readParamOverridesPatch(patch)))
      deps.changed()
    },
    invalidateModules: mounted => {
      for (const [id, entry] of entries) {
        if (!canRefresh(entry, id)) continue
        reading.delete(entry)
        if (!mounted.has(entry)) entry.loaded = false
      }
    },
    reloadModules: () => {
      for (const [moduleId, entry] of entries) {
        if (!deps.isPresent(moduleId)) { entries.delete(moduleId); continue }
        if (entry.pending) continue
        entry.loaded = false
        void read(moduleId)
      }
    },
    refreshModules: () => {
      for (const [moduleId, entry] of entries) {
        if (!deps.isPresent(moduleId)) { entries.delete(moduleId); continue }
        if (deps.hasRawDraft(moduleId) || paramsDirty(entry)) continue
        if (!deps.declares(moduleId)) {
          entry.values = { ...EMPTY_PARAMS }; entry.baseline = { ...EMPTY_PARAMS }; entry.loaded = true
          continue
        }
        entry.loaded = false
        void read(moduleId)
      }
    },
  }
}
