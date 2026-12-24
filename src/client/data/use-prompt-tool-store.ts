import type { PromptToolTranslate } from '../locales.ts'
import type { EngineMeta } from '../prompt-tool-types.ts'
import type { PromptToolHostApi } from './host-api.ts'
import { bridgeCall, errorMessage } from './bridge-client.ts'
import { readPublication } from '../../shared/publication.ts'
import { EMPTY_META, type HostDefaultModel } from './prompt-tool-fields.ts'
import { deepEqual, shouldReloadAfterModuleSave } from './dirty-state.ts'
import { createWorkspaceInstructions } from './workspace-instructions.ts'
import { createInstructionPolicyState } from './instruction-editor.ts'
import { createParamEditor, type ParamEditorDependencies } from './param-editor.ts'
import { createSerialTaskQueue } from './save-queue.ts'
import { invalidateRules, rulesDirty } from './rule-drafts.ts'
import { createWorkspaceDrafts } from './workspace-drafts.ts'
import { createTemplateRuleWriter } from './template-rule-writer.ts'
import { createModuleActions, type ModuleNameRefresh } from './module-actions.ts'
import { isVersionConflict, refreshOnly, type Publication } from './resource-track.ts'
import type { ModuleVariableScope } from '../../shared/module-variables.ts'
import {
  createVariablesDraft, emptyModuleVariables, readVariablesDraft, retryModuleVariablesPublication as retryModuleVariablesPublicationRequest,
  saveVariableRows, variableValues, variablesChanged, variablesDirty, type VariablesDraft,
} from './module-variables.ts'
import { VARIABLE_SECTIONS } from './layer-cards.ts'
import { canEditModule, moduleDeclares, ownsParamDraftKey } from './module-subject.ts'
import { modelChoiceValue } from './model-choice.ts'
import type { ModelReasoningView } from '../../shared/bridge-contract.ts'
import type {
  DraftsPort,
  HostApiPort,
  InstructionFilesPort,
  ModelsPort,
  ModuleActionsPort,
  ModuleFactsPort,
  NoticePort,
  ParamsPort,
  RuleEditingPort,
  VariablesPort,
} from './store-ports.ts'

import type { ModuleVariablesView } from './module-variables.ts'

export type PromptToolStore =
  ModuleFactsPort
  & DraftsPort
  & ParamsPort
  & VariablesPort
  & InstructionFilesPort
  & RuleEditingPort
  & ModuleActionsPort
  & NoticePort
  & ModelsPort
  & HostApiPort


type GlobalWorkspaceStore = Omit<PromptToolStore, keyof InstructionFilesPort | 'load'> & {
  load(options?: { silent?: boolean; sessionId?: string }): Promise<void>
  instructionsFor(sessionId?: string): ReturnType<typeof createWorkspaceInstructions>
  openWorkspace(sessionId?: string): Promise<void>
  releaseInstructions(sessionId?: string): void
}

export function createPromptToolStore(api: PromptToolHostApi, t: PromptToolTranslate) {
  const consumers = new Map<string | undefined, number>()
  let disposed = false
  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => {
    if (!disposed) listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  let queued = false
  function flushNotifications() {
    if (!queued) return
    queued = false
    for (const listener of listeners) listener()
  }
  function notify() {
    if (disposed || queued) return
    queued = true
    queueMicrotask(flushNotifications)
  }
  let currentSnapshot: GlobalWorkspaceStore | undefined
  function invalidate() {
    currentSnapshot = undefined
    notify()
  }
  const editorDrafts = createWorkspaceDrafts()
  const openEditors = new Map<object, Set<() => void>>()
  const mountEditor: DraftsPort['mountEditor'] = (resource, refresh) => {
    const views = openEditors.get(resource) ?? new Set<() => void>()
    views.add(refresh)
    openEditors.set(resource, views)
    return () => {
      views.delete(refresh)
      if (!views.size) openEditors.delete(resource)
    }
  }
  let modelCatalog: Record<string, string[]> = {}
  let modelReasoning: Record<string, ModelReasoningView> = {}
  let hostDefaultModel: HostDefaultModel | undefined
  let meta = EMPTY_META
  let moduleContentRevision = 0
  const publishMeta = (next: EngineMeta, refreshContents = true) => {
    meta = next
    if (refreshContents) moduleContentRevision++
    invalidate()
  }
  const markModuleDeclared = (moduleId: string, section: string): void => {
    const current = meta
    const modules = current.modules
    const module = modules?.find(candidate => candidate.id === moduleId)
    if (module === undefined || modules === undefined) return
    if (module.declares?.includes(section) === true) return
    publishMeta({ ...current, modules: modules.map(candidate => candidate.id === moduleId
      ? { ...candidate, declares: [...(candidate.declares ?? []), section] }
      : candidate) })
  }
  const variablesScopes = new Map<string, ModuleVariableScope>()
  const editableSubject = (moduleId: string): boolean =>
    canEditModule(meta.modules, moduleId)
  const assembledModule = (moduleId: string): boolean =>
    (meta.modules ?? []).some((module) => module.id === moduleId)
  const sectionDeclared = (moduleId: string, ...sections: readonly string[]): boolean =>
    moduleDeclares(meta.modules, moduleId, ...sections,
      ...(sections.includes('params') || sections.includes('layerSettings') ? ['modules', 'capabilities', 'moduleConfigs'] : [])) !== false
  const variablesDraftFor = (moduleId: string, scope: ModuleVariableScope): VariablesDraft => {
    const key = `${moduleId}:${scope}`
    const retained = editorDrafts.variables.get(key)
    if (retained !== undefined) return retained
    const created = createVariablesDraft(scope)
    editorDrafts.variables.set(key, created)
    return created
  }
  let loading = false
  let notice = ''
  let noticeKind: 'ok' | 'error' = 'ok'
  let draftRevision = 0
  const moduleDraftRevisions = new Map<string, number>()
  let draftInvalidation = 0
  const getDraftRevision = (moduleId?: string) => moduleId === undefined
    ? draftRevision : draftInvalidation + (moduleDraftRevisions.get(moduleId) ?? 0)
  const publishDrafts = (moduleId?: string) => {
    draftRevision += 1
    if (moduleId === undefined) draftInvalidation += 1
    else moduleDraftRevisions.set(moduleId, (moduleDraftRevisions.get(moduleId) ?? 0) + 1)
    notify()
  }

  const moduleSaveQueue = createSerialTaskQueue()
  let loadSeq = 0
  let metaSeq = 0
  let loadInFlight: Promise<void> | undefined
  let hasLoaded = false
  let draftVersion = 0
  const setModuleVariables: VariablesPort['setModuleVariables'] = (moduleId, next) => {
    const draft = variablesDraftFor(moduleId, variablesScopes.get(moduleId) ?? 'module')
    draftVersion += 1
    draft.rows = next
    invalidate()
    publishDrafts()
  }
  const setModuleVariableSettings: VariablesPort['setModuleVariableSettings'] = (moduleId, next) => {
    if ((variablesScopes.get(moduleId) ?? 'module') !== 'module') return
    const draft = variablesDraftFor(moduleId, 'module')
    draftVersion += 1
    Object.assign(draft, next)
    invalidate()
    publishDrafts()
  }
  const enqueueRuleTask = <T,>(task: () => Promise<T>): Promise<T> => moduleSaveQueue.enqueue(task)
  const reconcileRules = () => {
    if (!consumers.size || !api.isConnected() || document.visibilityState !== 'visible') return
    for (const draft of editorDrafts.rules.values()) if (draft.pending) void draft.pending.read()
  }

  let noticeTimer: ReturnType<typeof setTimeout> | undefined
  let failedVariableSave: VariablesDraft | undefined
  const showNotice = (kind: 'ok' | 'error', message: string, variables?: VariablesDraft) => {
    if (disposed) return
    failedVariableSave = variables
    clearTimeout(noticeTimer)
    if (kind === 'ok' && message) noticeTimer = setTimeout(clearNotice, 4000)
    notice = message
    noticeKind = kind
    invalidate()
  }

  const showPublication = (publication: Publication, success: string) => {
    if (publication.pending) showNotice('error', publication.error || t('publication.pending'))
    else showNotice('ok', success)
  }

  const clearNotice = () => {
    clearTimeout(noticeTimer)
    failedVariableSave = undefined
    notice = ''
    invalidate()
  }

  const contexts = new Map<string | undefined, ReturnType<typeof createWorkspaceInstructions>>()
  const policyState = createInstructionPolicyState(() => contexts.forEach(context => context.changed()))
  const instructionsFor = (sessionId?: string) => {
    let context = contexts.get(sessionId)
    if (!context) { context = createWorkspaceInstructions(sessionId, showNotice, policyState, notify, t); contexts.set(sessionId, context) }
    return context
  }

  const refreshVariables = async (moduleId: string, scope: ModuleVariableScope, verify = false): Promise<void> => {
    const draft = variablesDraftFor(moduleId, scope)
    if (!verify && scope === 'module' && !sectionDeclared(moduleId, ...VARIABLE_SECTIONS)) {
      draft.baseline ??= emptyModuleVariables()
      invalidate()
      return
    }
    const pending = readVariablesDraft(moduleId, draft, body => bridgeCall(t, 'moduleVariables', body, moduleId), t)
    invalidate()
    await pending
    invalidate()
    if (variablesScopes.get(moduleId) === scope && draft.error) showNotice('error', draft.error)
  }
  const reloadModuleVariables = async (moduleId: string): Promise<void> => {
    const draft = editorDrafts.variables.get(`${moduleId}:module`)
    if (!draft || draft.baseline?.publicationPending || variablesDirty(draft)) return
    Object.assign(draft, createVariablesDraft('module'), { latest: draft.latest, baseline: undefined, snapshot: undefined })
    await refreshVariables(moduleId, 'module', true)
  }
  const openModuleVariables: VariablesPort['openModuleVariables'] = (moduleId, scope) => {
    const draft = variablesDraftFor(moduleId, scope)
    if (!draft.baseline && !draft.loading) void refreshVariables(moduleId, scope)
    return mountEditor(draft, () => {
      if (!draft.loading && !draft.baseline?.publicationPending && !variablesDirty(draft)) void refreshVariables(moduleId, scope)
    })
  }
  const setModuleVariablesScope = (moduleId: string, scope: ModuleVariableScope): void => {
    if ((variablesScopes.get(moduleId) ?? 'module') === scope) return
    variablesScopes.set(moduleId, scope)
    invalidate()
    if (!variablesDraftFor(moduleId, scope).saving) void refreshVariables(moduleId, scope)
  }

  let refreshModels = false
  let modelLoad = 0
  let modelsLoading = false
  const loadModels = async (): Promise<void> => {
    if (modelsLoading && !refreshModels) return
    const sequence = ++modelLoad
    modelsLoading = true
    const request = bridgeCall(t, 'models', refreshModels ? { refresh: true } : undefined)
    refreshModels = false
    const res = await request
    if (disposed || sequence !== modelLoad) return
    modelsLoading = false
    if (!res.ok) return
    reasoningRequested.clear()
    modelCatalog = res.value.modelCatalog
    modelReasoning = {}
    invalidate()
  }

  const reasoningRequested = new Set<string>()
  const ensureModelReasoning = (provider: string, model: string): void => {
    if (provider.length === 0 || model.length === 0) return
    const key = modelChoiceValue(provider, model)
    if (reasoningRequested.has(key)) return
    reasoningRequested.add(key)
    const catalog = modelCatalog
    void (async () => {
      const res = await bridgeCall(t, 'modelReasoning', { provider, model })
      if (disposed || catalog !== modelCatalog) return
      if (!res.ok) { reasoningRequested.delete(key); return }
      modelReasoning = { ...modelReasoning, [key]: res.value.reasoning }
      invalidate()
    })()
  }

  const load = async (options?: { silent?: boolean; sessionId?: string }) => {
    if (!consumers.size) return
    if (loadInFlight) return loadInFlight
    const operation = (async (): Promise<void> => {
      const seq = ++loadSeq
      const metaRequest = ++metaSeq
      const previousDraftVersion = draftVersion
      const sessionId = options?.sessionId
      const instructionEditor = contexts.get(sessionId)?.editor
      if (!options?.silent) { loading = true; invalidate() }
      try {
        const instructionSnapshot = instructionEditor?.getPool()
        const policySnapshot = instructionEditor?.getPolicy()
        const boot = await bridgeCall(t, 'bootstrap', sessionId === undefined ? {} : { sessionId })
        if (seq !== loadSeq) return
        if (!boot.ok) {
          showNotice('error', t('store.bootFailed', { reason: boot.message ?? t('store.bridgeUnavailable') }))
          return
        }
        if (boot.meta !== undefined && metaRequest === metaSeq) publishMeta(boot.meta.meta)
        if (instructionEditor && policySnapshot && consumers.has(sessionId) && contexts.get(sessionId)?.editor === instructionEditor) {
          const policyRes = await bridgeCall(t, 'instructionsPolicy')
          if (seq !== loadSeq) return
          if (instructionEditor.getPool() === instructionSnapshot && contexts.get(sessionId)?.editor === instructionEditor) {
            contexts.get(sessionId)!.ingest({ instructions: boot.instructions, promptConfigs: boot.promptConfigs, policyResult: policyRes, expectPolicy: policySnapshot })
          }
        }
        if (previousDraftVersion !== draftVersion) return
        hostDefaultModel = boot.hostDefaultModel
        if (hasLoaded && !deepEqual(modelCatalog, boot.modelCatalog)) void loadModels()
        if (boot.globalParams !== undefined) paramEditor.applyGlobal(boot.globalParams)
        paramEditor.reloadModules()
        for (const moduleId of variablesScopes.keys()) {
          if (!assembledModule(moduleId)) variablesScopes.delete(moduleId)
        }
        for (const rulesDraft of editorDrafts.rules.values()) {
          if (rulesDraft.busy === undefined && !rulesDraft.pending) invalidateRules(rulesDraft, 'all')
        }
        publishDrafts()
        const pendingPublication = [...variablesScopes].flatMap(([moduleId, scope]) => {
          const draft = variablesDraftFor(moduleId, scope)
          return draft.error || draft.baseline?.publicationError || []
        })[0]
        if (pendingPublication) showNotice('error', pendingPublication)
        else clearNotice()
        hasLoaded = true
      } catch (error) {
        if (seq === loadSeq && previousDraftVersion === draftVersion) showNotice('error', t('store.readFailed', { reason: errorMessage(error) }))
        return
      } finally {
        if (seq === loadSeq && !options?.silent) { loading = false; invalidate() }
      }
    })()
    loadInFlight = operation
    try { return await operation } finally { loadInFlight = undefined }
  }

  const openWorkspace = async (sessionId?: string) => {
    if (disposed) return
    const context = instructionsFor(sessionId)
    const first = !consumers.size
    consumers.set(sessionId, (consumers.get(sessionId) ?? 0) + 1)
    if (first) {
      reconcileRules()
      void loadModels()
    }
    if (!hasLoaded) await load({ sessionId })
    if (consumers.has(sessionId) && contexts.get(sessionId) === context) await context.ensure()
  }

  const releaseInstructions = (sessionId?: string) => {
    // A replacement surface may already have rendered with this context before its effect attaches.
    queueMicrotask(() => {
      const count = consumers.get(sessionId) ?? 0
      if (count > 1) { consumers.set(sessionId, count - 1); return }
      consumers.delete(sessionId)
      const context = contexts.get(sessionId)
      if (context?.hasDraft()) context.invalidate()
      else contexts.delete(sessionId)
    })
  }

  const paramDeps: ParamEditorDependencies = {
    t, mountEditor, entries: editorDrafts.params,
    isPresent: assembledModule,
    declares: moduleId => sectionDeclared(moduleId, 'params', 'layerSettings'),
    canEdit: editableSubject,
    hasRawDraft: moduleId => [...editorDrafts.fields].some(([key, field]) => ownsParamDraftKey(key, moduleId) && (field.text !== field.source || field.error !== '')),
    enqueue: task => moduleSaveQueue.enqueue(task),
    changed: invalidate,
    edited: () => {
      draftVersion += 1
      invalidate()
      publishDrafts()
    },
    showNotice,
    prepareRefresh: scope => {
      if (scope === 'global') return async () => { await load({ silent: true }) }
      const previousDraftVersion = draftVersion
      const noUnsavedDrafts = ![...contexts.values()].some(context => context.hasDraft())
      return async () => {
        if (shouldReloadAfterModuleSave(previousDraftVersion, draftVersion, noUnsavedDrafts)) await load({ silent: true })
      }
    },
  }
  const paramEditor = createParamEditor(paramDeps)

  const saveModuleVariables: VariablesPort['saveModuleVariables'] = async (moduleId, action) => {
    if (!editableSubject(moduleId)) {
      showNotice('error', t('store.noSubject'))
      return false
    }
    const scope = variablesScopes.get(moduleId) ?? 'module'
    const draft = variablesDraftFor(moduleId, scope)
    if (draft.baseline === undefined) {
      showNotice('error', t('store.modulePending'))
      return false
    }
    const { rows, enabled, variableGroup, latest } = draft
    draft.saving += 1
    invalidate()
    return moduleSaveQueue.enqueue(async () => {
      try {
        if (latest !== draft.latest) return false
        const baseline = draft.baseline
        await saveVariableRows(moduleId, draft, action === 'clear' ? [] : rows, enabled,
          body => bridgeCall(t, 'moduleVariables', body, moduleId), t, editorDrafts.rules.get(moduleId), variableGroup)
        if (action === 'clear' && draft.rows === rows) draft.rows = []
        if (draft.baseline && draft.baseline !== baseline && (draft.baseline.publicationPending || openEditors.has(draft) || failedVariableSave === draft)) {
          showPublication(readPublication(draft.baseline), t('store.variablesSaved'))
        }
        return action === 'clear' || !draft.baseline?.publicationPending
      } catch (error) {
        if (isVersionConflict(error)) await refreshVariables(moduleId, scope, true)
        draft.error = errorMessage(error)
        if ((variablesScopes.get(moduleId) ?? 'module') === scope) showNotice('error', draft.error, draft)
        return false
      } finally { draft.saving -= 1; invalidate(); publishDrafts() }
    })
  }

  const retryModuleVariablesPublication = async (moduleId: string): Promise<boolean> => {
    if (!editableSubject(moduleId)) {
      showNotice('error', t('store.noSubject'))
      return false
    }
    const scope = variablesScopes.get(moduleId) ?? 'module'
    const draft = variablesDraftFor(moduleId, scope)
    return moduleSaveQueue.enqueue(async () => {
      if (!draft.baseline?.publicationPending) {
        await refreshVariables(moduleId, scope)
        return !draft.error
      }
      const result = await retryModuleVariablesPublicationRequest(moduleId, draft.baseline, body => bridgeCall(t, 'moduleVariables', body, moduleId), t)
      draft.baseline = result.baseline
      draft.error = result.publicationError ?? ''
      invalidate()
      if (result.baseline.publicationPending || openEditors.has(draft)) showPublication(readPublication(result.baseline), t('publication.done'))
      return !result.baseline.publicationPending
    }).catch(error => { showNotice('error', errorMessage(error)); return false })
  }

  const moduleVariables = (moduleId: string): ModuleVariablesView => {
    const scope = variablesScopes.get(moduleId) ?? 'module'
    const draft = variablesDraftFor(moduleId, scope)
    const { variables, issues, valid } = variableValues(draft)
    return {
      scope,
      rows: draft.rows,
      savedRows: draft.savedRows,
      issues,
      values: variables,
      saving: draft.saving > 0,
      changed: variablesChanged(draft, valid),
      inherited: draft.snapshot?.global ?? {},
      enabled: draft.enabled,
      variableGroup: draft.variableGroup,
      loading: draft.loading || draft.baseline === undefined,
      error: draft.error,
      publicationPending: draft.baseline?.publicationPending === true,
    }
  }

  const changeModuleCapability = (moduleId: string, action: 'create' | 'remove', id: string): Promise<{ ok: boolean; publication?: Publication }> => {
    if (!editableSubject(moduleId)) {
      showNotice('error', t('store.noSubject'))
      return Promise.resolve({ ok: false })
    }
    return moduleSaveQueue.enqueue(async () => {
      const result = await bridgeCall(t, 'moduleCapability', { action, capabilityId: id, expectedModuleId: moduleId }, moduleId)
      if (!result.ok) {
        showNotice('error', t('store.capabilityChangeFailed', { reason: result.message ?? t('store.bridgeUnavailable') }))
        return { ok: false }
      }
      const publication = readPublication(result.value)
      await load({ silent: true })
      showPublication(publication, t(action === 'remove' ? 'store.capabilityRemoved' : 'store.capabilityAdded', { id }))
      return { ok: true, publication }
    })
  }
  const retryModuleCapability = (moduleId: string): Promise<{ ok: boolean; publication?: Publication }> => {
    if (!editableSubject(moduleId)) {
      showNotice('error', t('store.noSubject'))
      return Promise.resolve({ ok: false })
    }
    return moduleSaveQueue.enqueue(async () => {
      const result = await bridgeCall(t, 'moduleCapability', refreshOnly(moduleId), moduleId)
      if (!result.ok) {
        showNotice('error', t('store.capabilityPublishFailed', { reason: result.message ?? t('store.bridgeUnavailable') }))
        return { ok: false }
      }
      const publication = readPublication(result.value)
      await load({ silent: true })
      showPublication(publication, t('publication.done'))
      return { ok: true, publication }
    })
  }
  const createModuleCapability = (moduleId: string, id: string) => changeModuleCapability(moduleId, 'create', id)
  const removeModuleCapability = (moduleId: string, id: string) => changeModuleCapability(moduleId, 'remove', id)

  const refreshModules = async (nameChange?: ModuleNameRefresh, resuming = false): Promise<boolean> => {
    if (nameChange !== undefined) {
      const draft = editorDrafts.rules.get(nameChange.moduleId)
      if (draft !== undefined) { invalidateRules(draft, 'settings'); publishDrafts(nameChange.moduleId) }
    }
    const seq = ++metaSeq
    const result = await bridgeCall(t, 'meta')
    if (seq !== metaSeq || !result.ok) return false
    if (resuming) {
      if (!consumers.size || document.visibilityState !== 'visible') return false
      if (!deepEqual(meta, result.value.meta)) publishMeta(result.value.meta)
      // Multiple surfaces can display the same draft; only one mounted view needs to read it.
      for (const views of openEditors.values()) views.values().next().value?.()
      for (const [id, draft] of editorDrafts.rules) {
        if (!draft.loaded || draft.busy || draft.pending || draft.retry || draft.publicationPending
          || draft.activationPending || draft.composing?.size || rulesDirty(draft)) continue
        invalidateRules(draft, 'all')
        publishDrafts(id)
      }
      return true
    }
    if (nameChange !== undefined) {
      publishMeta({ ...meta, modules: result.value.meta.modules }, false)
      return true
    }
    publishMeta(result.value.meta)
    paramEditor.refreshModules()
    for (const draft of editorDrafts.rules.values()) if (draft.busy === undefined) invalidateRules(draft, 'all')
    publishDrafts()
    return true
  }
  const moduleActions = createModuleActions({ t, enqueue: enqueueRuleTask, refresh: refreshModules, changed: notify })
  const createModule = (): Promise<string | undefined> => {
    return moduleActions.create().then(result => {
      if (!result.ok) { showNotice('error', result.message ?? t('store.createFailed')); return undefined }
      if (result.refreshError !== undefined) showNotice('error', t('moduleSwitcher.notice.refreshFailed'))
      return result.value.id
    })
  }
  const templateWriter = createTemplateRuleWriter({
    t,
    drafts: editorDrafts, modules: () => meta.modules, changed: publishDrafts,
    markDeclared: (moduleId, section) => {
      markModuleDeclared(moduleId, section)
      return reloadModuleVariables(moduleId)
    },
    enqueue: enqueueRuleTask, actions: moduleActions,
    reconcileRules,
  })

  function getSnapshot(): GlobalWorkspaceStore {
    return currentSnapshot ??= {
      editorDrafts,
      mountEditor,
      api,
      subscribe,
      flushNotifications,
      getDraftRevision,
      publishDrafts,
      meta,
      sectionDeclared,
      moduleContentRevision,
      loading,
      modelCatalog,
      modelReasoning,
      loadModels,
      ensureModelReasoning,
      hostDefaultModel,
      instructionsFor,
      openWorkspace,
      releaseInstructions,
      notice,
      noticeKind,
      load,
      showNotice,
      persistParamOverrides: paramEditor.persistParamOverrides,
      moduleParamsOf: paramEditor.moduleParamsOf,
      openParams: paramEditor.openParams,
      setModuleParam: paramEditor.setModuleParam,
      globalParams: paramEditor.globalParams,
      globalParamsLoaded: paramEditor.globalParamsLoaded,
      setGlobalParam: paramEditor.setGlobalParam,
      persistGlobalParams: paramEditor.persistGlobalParams,
      publicationOf: paramEditor.publicationOf,
      retryParamPublication: paramEditor.retryParamPublication,
      enqueueRuleTask,
      reconcileRules,
      moduleVariables,
      openModuleVariables,
      setModuleVariablesScope,
      setModuleVariables,
      setModuleVariableSettings,
      saveModuleVariables,
      retryModuleVariablesPublication,
      createModuleCapability,
      removeModuleCapability,
      retryModuleCapability,
      createModule,
      moduleActions,
      reloadModuleVariables,
      createTemplateRule: templateWriter,
    }
  }
  return {
    getSnapshot, subscribe,
    connectionReset() {
      refreshModels = true
      if (!consumers.size || document.visibilityState !== 'visible') return
      reconcileRules()
      void loadModels()
    },
    visibilityChanged() {
      if (!consumers.size || document.visibilityState !== 'visible' || !api.isConnected()) return
      reconcileRules()
      if (refreshModels) void loadModels()
      if (!hasLoaded || loadInFlight) return
      for (const sessionId of consumers.keys()) {
        const context = contexts.get(sessionId)
        if (!context || context.editor.getPool().drafts.some(draft => draft.saving)) continue
        context.invalidate()
        void context.ensure()
      }
      void refreshModules(undefined, true)
    },
    dispose() {
      disposed = true
      clearTimeout(noticeTimer)
      loadSeq++
      metaSeq++
      listeners.clear()
      openEditors.clear()
      contexts.clear()
      consumers.clear()
    },
  }
}
