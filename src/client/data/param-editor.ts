import { bridgeCall } from './bridge-client.ts'
import { deepEqual } from './dirty-state.ts'
import { buildParamOverrides, EMPTY_PARAMS, paramSnapshot, readParamOverridesPatch, type ParamSnapshot } from './param-overrides.ts'
import type { DraftsPort, ParamsPort } from './store-ports.ts'
import type { SerialTaskQueue } from './save-queue.ts'
import type { PromptToolTranslate } from '../locales.ts'
import { acceptPublication, refreshOnly, mergeDraft, type DraftPublication } from './resource-track.ts'

interface ParamEntry extends DraftPublication {
  values: ParamSnapshot
  baseline: ParamSnapshot
  loaded: boolean
  saving?: boolean
}

export interface ParamEditorDependencies {
  t: PromptToolTranslate
  mountEditor: DraftsPort['mountEditor']
  isPresent: (moduleId: string) => boolean
  declares: (moduleId: string) => boolean
  canEdit: (moduleId: string) => boolean
  globalEnabled: () => boolean
  hasRawDraft: (moduleId: string) => boolean
  enqueue: SerialTaskQueue['enqueue']
  changed: () => void
  edited: () => void
  showNotice: (kind: 'ok' | 'error', message: string) => void
  prepareRefresh: (scope: 'module' | 'global') => () => Promise<void>
}

export interface ParamEditor extends ParamsPort {
  applyGlobal: (patch: Record<string, unknown>) => void
  reloadModules: () => void
  refreshModules: () => void
}

function acceptParams(entry: ParamEntry, incoming: ParamSnapshot) {
  entry.values = mergeDraft(entry.values, entry.baseline, incoming)
  entry.baseline = incoming
  entry.loaded = true
}

const emptyEntry = (): ParamEntry => ({ values: { ...EMPTY_PARAMS }, baseline: { ...EMPTY_PARAMS }, loaded: false })

export function createParamEditor(deps: ParamEditorDependencies): ParamEditor {
  const { t } = deps
  const entries = new Map<string, ParamEntry>()
  const reading = new Set<ParamEntry>()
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
    reading.add(entry)
    const baseline = entry.baseline
    try {
      const result = await bridgeCall(t, 'paramOverrides', {}, moduleId)
      if (entry.saving || entry.baseline !== baseline) return
      if (moduleId !== undefined && (!deps.isPresent(moduleId) || entries.get(moduleId) !== entry || !deps.declares(moduleId))) return
      if (!result.ok) {
        const reason = result.message ?? t('store.bridgeUnavailable')
        deps.showNotice('error', moduleId === undefined ? t('store.readFailed', { reason }) : t('param.readFailed', { moduleId, reason }))
        return
      }
      acceptParams(entry, paramSnapshot(readParamOverridesPatch(result.value.effective ?? result.value.overrides ?? {})))
      deps.changed()
    } finally { reading.delete(entry) }
  }

  const persist = async (target: { scope: 'global' } | { scope: 'module'; moduleId: string }): Promise<void> => {
    const editable = target.scope === 'global' ? deps.globalEnabled() : deps.canEdit(target.moduleId)
    if (!editable) { deps.showNotice('error', t('store.noSubject')); return }
    const entry = target.scope === 'global' ? global : entryOf(target.moduleId)
    if (!entry.loaded) { deps.showNotice('error', t('store.modulePending')); return }
    const refresh = deps.prepareRefresh(target.scope)
    await deps.enqueue(async () => {
      const submitted = entry.values
      const overrides = buildParamOverrides(submitted, entry.baseline)
      entry.saving = true
      const result = await (target.scope === 'global'
        ? bridgeCall(t, 'paramOverrides', { overrides })
        : bridgeCall(t, 'paramOverrides', { overrides, expectedModuleId: target.moduleId }, target.moduleId))
        .finally(() => { entry.saving = false })
      if (!result.ok) {
        if (entry.values === submitted) deps.showNotice('error', t('param.saveFailed', { reason: result.message ?? t('store.bridgeUnavailable') }))
        return
      }
      entry.baseline = submitted
      acceptPublication(entry, result.value)
      if (entry.values === submitted) await refresh()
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
        if (entry.saving || entry.publicationPending || deps.hasRawDraft(moduleId ?? 'global') || !deepEqual(entry.values, entry.baseline)) return
        void read(moduleId)
      })
    },
    setModuleParam: (moduleId, key, value) => {
      const entry = entryOf(moduleId)
      entry.values = { ...entry.values, [key]: value } as ParamSnapshot
      deps.edited()
    },
    persistParamOverrides: moduleId => persist({ scope: 'module', moduleId }),
    get globalParams() { return global.values },
    get globalParamsLoaded() { return global.loaded },
    setGlobalParam: (key, value) => {
      global.values = { ...global.values, [key]: value } as ParamSnapshot
      deps.edited()
    },
    persistGlobalParams: () => persist({ scope: 'global' }),
    publicationOf,
    retryParamPublication,
    applyGlobal: patch => {
      acceptParams(global, paramSnapshot(readParamOverridesPatch(patch)))
      deps.changed()
    },
    reloadModules: () => {
      for (const [moduleId, entry] of entries) {
        if (!deps.isPresent(moduleId)) { entries.delete(moduleId); continue }
        entry.loaded = false
        void read(moduleId)
      }
    },
    refreshModules: () => {
      for (const [moduleId, entry] of entries) {
        if (!deps.isPresent(moduleId)) { entries.delete(moduleId); continue }
        if (deps.hasRawDraft(moduleId) || !deepEqual(entry.values, entry.baseline)) continue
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
