import { bridgeCall } from './bridge-client.ts'
import { deepEqual } from './dirty-state.ts'
import { buildParamOverrides, EMPTY_PARAMS, paramSnapshot, readParamOverridesPatch, type ParamSnapshot } from './param-overrides.ts'
import { SHARED_PARAM_KEYS } from './prompt-tool-fields.ts'
import type { ParamsPort } from './store-ports.ts'
import type { SerialTaskQueue } from './save-queue.ts'
import { MODULE_PENDING_MESSAGE, NO_SUBJECT_MESSAGE } from './module-subject.ts'
import { readPublication } from '../../shared/publication.ts'

interface ParamEntry {
  values: ParamSnapshot
  baseline: ParamSnapshot
  loaded: boolean
  publicationPending?: boolean
  publicationError?: string
}

export interface ParamEditorDependencies {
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

const emptyEntry = (): ParamEntry => ({ values: { ...EMPTY_PARAMS }, baseline: { ...EMPTY_PARAMS }, loaded: false })

export function createParamEditor(deps: ParamEditorDependencies): ParamEditor {
  const entries = new Map<string, ParamEntry>()
  const reading = new Set<string>()
  const global = emptyEntry()
  const entryOf = (moduleId: string): ParamEntry => {
    const retained = entries.get(moduleId)
    if (retained !== undefined) return retained
    const created = emptyEntry()
    entries.set(moduleId, created)
    return created
  }

  const read = async (moduleId: string): Promise<void> => {
    const entry = entryOf(moduleId)
    const readingValues = entry.values
    if (!deps.declares(moduleId)) { entry.loaded = true; return }
    if (reading.has(moduleId)) return
    reading.add(moduleId)
    try {
      const result = await bridgeCall('paramOverrides', {}, moduleId)
      if (!deps.isPresent(moduleId) || entries.get(moduleId) !== entry || !deps.declares(moduleId)) return
      if (!result.ok) {
        deps.showNotice('error', `模块 ${moduleId} 参数读取失败：` + (result.message ?? 'settings bridge unavailable'))
        return
      }
      const next = paramSnapshot(readParamOverridesPatch(result.value.effective ?? result.value.overrides ?? {}))
      entry.baseline = { ...next }
      for (const key of SHARED_PARAM_KEYS) if (!deepEqual(entry.values[key], readingValues[key])) Object.assign(next, { [key]: entry.values[key] })
      entry.values = next
      entry.loaded = true
      deps.changed()
    } finally { reading.delete(moduleId) }
  }

  const persist = async (target: { scope: 'global' } | { scope: 'module'; moduleId: string }): Promise<void> => {
    const editable = target.scope === 'global' ? deps.globalEnabled() : deps.canEdit(target.moduleId)
    if (!editable) { deps.showNotice('error', NO_SUBJECT_MESSAGE); return }
    const entry = target.scope === 'global' ? global : entryOf(target.moduleId)
    if (!entry.loaded) { deps.showNotice('error', MODULE_PENDING_MESSAGE); return }
    const refresh = deps.prepareRefresh(target.scope)
    await deps.enqueue(async () => {
      const submitted = entry.values
      const overrides = buildParamOverrides(submitted, entry.baseline)
      const result = target.scope === 'global'
        ? await bridgeCall('paramOverrides', { overrides })
        : await bridgeCall('paramOverrides', { overrides, expectedModuleId: target.moduleId }, target.moduleId)
      if (!result.ok) {
        if (entry.values === submitted) deps.showNotice('error', '参数保存失败：' + (result.message ?? 'settings bridge unavailable'))
        return
      }
      entry.baseline = submitted
      const publication = readPublication(result.value)
      entry.publicationPending = publication.pending
      entry.publicationError = publication.error
      if (entry.values === submitted) await refresh()
    })
  }

  const publicationOf = (scope: 'module' | 'global', moduleId?: string): { pending: boolean; error?: string } => {
    const entry = scope === 'global' ? global : entryOf(moduleId ?? '')
    return { pending: entry.publicationPending === true, ...(entry.publicationError === undefined ? {} : { error: entry.publicationError }) }
  }
  const retryParamPublication = async (scope: 'module' | 'global', moduleId?: string): Promise<void> => {
    if (scope === 'module' && (moduleId === undefined || !deps.canEdit(moduleId))) {
      deps.showNotice('error', NO_SUBJECT_MESSAGE)
      return
    }
    const entry = scope === 'global' ? global : entryOf(moduleId ?? '')
    await deps.enqueue(async () => {
      const result = scope === 'global'
        ? await bridgeCall('paramOverrides', { refreshOnly: true })
        : await bridgeCall('paramOverrides', { refreshOnly: true, expectedModuleId: moduleId }, moduleId)
      if (!result.ok) {
        deps.showNotice('error', '参数发布重试失败：' + (result.message ?? 'settings bridge unavailable'))
        return
      }
      const publication = readPublication(result.value)
      entry.publicationPending = publication.pending
      entry.publicationError = publication.error
      deps.showNotice(publication.pending ? 'error' : 'ok', publication.error ?? '参数发布已完成')
      deps.changed()
    })
  }
  return {
    moduleParamsOf: moduleId => entryOf(moduleId).values,
    ensureModuleParams: moduleId => { if (!entryOf(moduleId).loaded) void read(moduleId) },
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
      global.values = paramSnapshot(readParamOverridesPatch(patch))
      global.baseline = { ...global.values }
      global.loaded = true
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
