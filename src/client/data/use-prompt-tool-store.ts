import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { PromptToolTranslate } from '../locales.ts'
import type { EngineMeta } from '../prompt-tool-types.ts'
import type { PromptToolHostApi } from './host-api.ts'
import { bridgeCall, errorMessage } from './bridge-client.ts'
import { readPublication } from '../../shared/publication.ts'
import {
  EMPTY_FIELDS,
  EMPTY_META,
  fieldsFromView,
  type Fields,
  type HostDefaultModel,
} from './prompt-tool-fields.ts'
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
import { createVariablesDraft, readVariablesDraft, retryModuleVariablesPublication as retryModuleVariablesPublicationRequest, saveModuleVariables as saveModuleVariablesRequest, variablesDirty, type VariablesDraft } from './module-variables.ts'
import { canEditModule, moduleDeclares, ownsParamDraftKey, subjectDraftKey } from './module-subject.ts'
import { modulesEnabledOps } from '../../shared/module-settings.ts'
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

export interface PromptToolSettingsTransport {
  scope: ConfigForm<Record<string, unknown>>
  saved(): void
}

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


export type GlobalWorkspaceStore = Omit<PromptToolStore, keyof InstructionFilesPort | 'load'> & {
  load(options?: { silent?: boolean; sessionId?: string }): Promise<Fields>
  instructionsFor(sessionId?: string): ReturnType<typeof createWorkspaceInstructions>
  openWorkspace(sessionId?: string): Promise<void>
  releaseInstructions(sessionId?: string): void
}

export function createPromptToolStore(api: PromptToolHostApi, settings: PromptToolSettingsTransport, t: PromptToolTranslate) {
  const consumers = new Map<string | undefined, number>()
  let disposed = false
  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => {
    if (!disposed) listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  let queued = false
  function notify() {
    if (disposed || queued) return
    queued = true
    queueMicrotask(() => {
      queued = false
      for (const listener of listeners) listener()
    })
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
  let fields = EMPTY_FIELDS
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
  let savedModulesEnabled = EMPTY_FIELDS.modulesEnabled
  const variablesScopes = new Map<string, ModuleVariableScope>()
  const editableSubject = (moduleId: string): boolean =>
    canEditModule({ modulesEnabled: fields.modulesEnabled }, meta.modules, moduleId)
  const assembledModule = (moduleId: string): boolean =>
    (meta.modules ?? []).some((module) => module.id === moduleId)
  const sectionDeclared = (moduleId: string, ...sections: readonly string[]): boolean =>
    moduleDeclares(meta.modules, moduleId, ...sections,
      ...(sections.includes('params') || sections.includes('layerSettings') ? ['modules', 'capabilities', 'moduleConfigs'] : [])) !== false
  const variablesDraftFor = (moduleId: string | undefined, scope: ModuleVariableScope): VariablesDraft | undefined => {
    const key = subjectDraftKey(moduleId, scope)
    if (key === undefined) return undefined
    const retained = editorDrafts.variables.get(key)
    if (retained !== undefined) return retained
    const created = createVariablesDraft(scope)
    editorDrafts.variables.set(key, created)
    return created
  }
  let loading = false
  let notice = ''
  let noticeKind: 'ok' | 'error' = 'ok'
  const publishFields = (next: Fields) => {
    fields = next
    invalidate()
  }
  const getFields = () => fields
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

  let revision: number | undefined
  const saveQueue = createSerialTaskQueue()
  const moduleSaveQueue = createSerialTaskQueue()
  let loadSeq = 0
  let metaSeq = 0
  let loadInFlight: Promise<Fields> | undefined
  let hasLoaded = false
  let draftVersion = 0
  const setModuleVariables = (moduleId: string, next: Record<string, string>) => {
    const draft = variablesDraftFor(moduleId, variablesScopes.get(moduleId) ?? 'module')
    if (draft === undefined) return
    draftVersion += 1
    draft.variables = next
    invalidate()
    publishDrafts()
  }
  const setModuleVariablesEnabled = (moduleId: string, next: boolean) => {
    if ((variablesScopes.get(moduleId) ?? 'module') !== 'module') return
    const draft = variablesDraftFor(moduleId, 'module')
    if (draft === undefined) return
    draftVersion += 1
    draft.enabled = next
    invalidate()
    publishDrafts()
  }
  const enqueueModuleTask = <T,>(moduleId: string | undefined, task: () => Promise<T>): Promise<T> => moduleSaveQueue.enqueue(async () => {
    if (moduleId === undefined) throw new Error(t('store.noSubject'))
    return task()
  })
  const enqueueRuleTask = <T,>(task: () => Promise<T>): Promise<T> => moduleSaveQueue.enqueue(task)
  const reconcileRules = () => {
    if (!consumers.size || !api.isConnected() || document.visibilityState !== 'visible') return
    for (const draft of editorDrafts.rules.values()) if (draft.pending) void draft.pending.read()
  }

  const showNotice = (kind: 'ok' | 'error', message: string) => {
    notice = message
    noticeKind = kind
    invalidate()
  }

  const showPublication = (publication: Publication, success: string) => {
    if (publication.pending) showNotice('error', publication.error || t('publication.pending'))
    else showNotice('ok', success)
  }

  const clearNotice = () => {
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

  const refreshVariables = async (moduleId: string, scope: ModuleVariableScope): Promise<void> => {
    const draft = variablesDraftFor(moduleId, scope)
    if (draft === undefined) return
    if (!sectionDeclared(moduleId, 'variables', 'variablesEnabled') && scope === 'module') {
      draft.baseline ??= { scope, variables: {}, enabled: true, revisions: {} }
      invalidate()
      return
    }
    const pending = readVariablesDraft(moduleId, draft, body => bridgeCall(t, 'moduleVariables', body, moduleId), t)
    invalidate()
    await pending
    invalidate()
    if (variablesScopes.get(moduleId) === scope && draft.error) showNotice('error', draft.error)
  }
  const openModuleVariables: VariablesPort['openModuleVariables'] = (moduleId, scope) => {
    const draft = variablesDraftFor(moduleId, scope)
    if (!draft) return
    if (!draft.baseline && !draft.loading) void refreshVariables(moduleId, scope)
    return mountEditor(draft, () => {
      if (!draft.loading && !draft.baseline?.publicationPending && !variablesDirty(draft)) void refreshVariables(moduleId, scope)
    })
  }
  const setModuleVariablesScope = (moduleId: string, scope: ModuleVariableScope): void => {
    if ((variablesScopes.get(moduleId) ?? 'module') === scope) return
    variablesScopes.set(moduleId, scope)
    invalidate()
    void refreshVariables(moduleId, scope)
  }

  let refreshModels = false
  const loadModels = async (): Promise<void> => {
    const request = bridgeCall(t, 'models', refreshModels ? { refresh: true } : undefined)
    refreshModels = false
    const res = await request
    if (!disposed && res.ok) setModelCatalog(res.value.modelCatalog ?? {})
  }

  const reasoningRequested = new Set<string>()
  function setModelCatalog(catalog: Record<string, string[]>) {
    reasoningRequested.clear()
    modelCatalog = catalog
    invalidate()
  }
  const ensureModelReasoning = (provider: string, model: string): void => {
    if (provider.length === 0 || model.length === 0) return
    const key = modelChoiceValue(provider, model)
    if (reasoningRequested.has(key)) return
    reasoningRequested.add(key)
    void (async () => {
      const res = await bridgeCall(t, 'modelReasoning', { provider, model })
      if (!res.ok) return
      modelReasoning = { ...modelReasoning, [key]: res.value.reasoning }
      invalidate()
    })()
  }

  const load = async (options?: { silent?: boolean; sessionId?: string }) => {
    if (!consumers.size) return fields
    if (loadInFlight) return loadInFlight
    const operation = (async (): Promise<Fields> => {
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
        if (seq !== loadSeq) return EMPTY_FIELDS
        if (!boot.ok) {
          showNotice('error', t('store.bootFailed', { reason: boot.message ?? t('store.bridgeUnavailable') }))
          return EMPTY_FIELDS
        }
        if (boot.meta !== undefined && metaRequest === metaSeq) publishMeta(boot.meta.meta)
        if (instructionEditor && policySnapshot && consumers.has(sessionId) && contexts.get(sessionId)?.editor === instructionEditor) {
          const policyRes = await bridgeCall(t, 'instructionsPolicy')
          if (seq !== loadSeq) return EMPTY_FIELDS
          if (instructionEditor.getPool() === instructionSnapshot && contexts.get(sessionId)?.editor === instructionEditor) {
            contexts.get(sessionId)!.ingest({ instructions: boot.instructions, promptConfigs: boot.promptConfigs, policyResult: policyRes, expectPolicy: policySnapshot })
          }
        }
        const fieldsChanged = previousDraftVersion !== draftVersion
        if (!fieldsChanged) {
          setModelCatalog(boot.modelCatalog ?? {})
          hostDefaultModel = boot.hostDefaultModel
          const next = fieldsFromView(boot.value)
          publishFields(next)
          savedModulesEnabled = next.modulesEnabled
          revision = boot.value.revision
          if (boot.globalParams !== undefined) paramEditor.applyGlobal(boot.globalParams)
        }
        if (fieldsChanged) return fields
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
          return draft?.error ?? draft?.baseline?.publicationError ?? []
        })[0]
        if (pendingPublication) showNotice('error', pendingPublication)
        else clearNotice()
        hasLoaded = true
        return fields
      } catch (error) {
        if (seq === loadSeq && previousDraftVersion === draftVersion) showNotice('error', t('store.readFailed', { reason: errorMessage(error) }))
        return EMPTY_FIELDS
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
    t, mountEditor,
    isPresent: assembledModule,
    declares: moduleId => sectionDeclared(moduleId, 'params', 'layerSettings'),
    canEdit: editableSubject,
    globalEnabled: () => fields.modulesEnabled,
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

  const saveModuleVariables = async (moduleId: string, next?: Record<string, string>, enabledOverride?: boolean): Promise<boolean> => {
    if (!editableSubject(moduleId)) {
      showNotice('error', t('store.noSubject'))
      return false
    }
    const scope = variablesScopes.get(moduleId) ?? 'module'
    const draft = variablesDraftFor(moduleId, scope)
    if (draft === undefined) {
      showNotice('error', t('store.noSubject'))
      return false
    }
    if (draft.baseline === undefined) {
      showNotice('error', t('store.modulePending'))
      return false
    }
    const previousValues = draft.variables
    const desired = { variables: { ...(next ?? draft.variables) }, enabled: enabledOverride ?? draft.enabled }
    return enqueueModuleTask(moduleId, async () => {
      draft.saving = true
      invalidate()
      try {
        const baseline = draft.baseline
        if (!baseline) throw new Error(t('store.modulePending'))
        const res = await saveModuleVariablesRequest(moduleId, baseline, desired, body => bridgeCall(t, 'moduleVariables', body, moduleId), t)
        draft.baseline = res.baseline
        if (next !== undefined && draft.variables === previousValues) draft.variables = { ...next }
        draft.error = res.publicationError ?? ''
        if ((variablesScopes.get(moduleId) ?? 'module') === scope) showPublication(readPublication(res.baseline), t('store.variablesSaved'))
        return !res.baseline.publicationPending
      } catch (error) {
        if (isVersionConflict(error)) await refreshVariables(moduleId, scope)
        draft.error = errorMessage(error)
        if ((variablesScopes.get(moduleId) ?? 'module') === scope) showNotice('error', draft.error)
        return false
      } finally { draft.saving = false; invalidate(); publishDrafts() }
    })
  }

  const retryModuleVariablesPublication = async (moduleId: string): Promise<boolean> => {
    if (!editableSubject(moduleId)) {
      showNotice('error', t('store.noSubject'))
      return false
    }
    const scope = variablesScopes.get(moduleId) ?? 'module'
    const draft = variablesDraftFor(moduleId, scope)
    if (draft === undefined) return false
    return enqueueModuleTask(moduleId, async () => {
      if (!draft.baseline?.publicationPending) {
        await refreshVariables(moduleId, scope)
        return !draft.error
      }
      const result = await retryModuleVariablesPublicationRequest(moduleId, draft.baseline, body => bridgeCall(t, 'moduleVariables', body, moduleId), t)
      draft.baseline = result.baseline
      draft.error = result.publicationError ?? ''
      invalidate()
      if ((variablesScopes.get(moduleId) ?? 'module') === scope) showPublication(readPublication(result.baseline), t('publication.done'))
      return !result.baseline.publicationPending
    }).catch(error => { showNotice('error', errorMessage(error)); return false })
  }

  const moduleVariables = (moduleId: string): ModuleVariablesView => {
    const scope = variablesScopes.get(moduleId) ?? 'module'
    const draft = variablesDraftFor(moduleId, scope)
    return {
      scope,
      values: draft?.variables ?? {},
      inherited: draft?.snapshot?.global ?? {},
      enabled: draft?.enabled ?? true,
      loading: draft === undefined ? false : draft.loading || draft.baseline === undefined,
      error: draft?.error ?? '',
      publicationPending: draft?.baseline?.publicationPending === true,
    }
  }

  const toggle = () => {
    const modulesEnabled = !fields.modulesEnabled
    const version = ++draftVersion
    publishFields({ ...fields, modulesEnabled })
    void saveQueue.enqueue(async () => {
      if (disposed) return
      const ops = modulesEnabledOps(modulesEnabled)
      const expected = revision ?? settings.scope.getSnapshot().revision
      try {
        const accepted = await settings.scope.mutate(ops, expected)
        if (disposed) return
        // ConfigForm refreshes its mirror before reporting a rejected write.
        const latest = settings.scope.getSnapshot()
        revision = latest.revision
        if (!accepted) {
          if (latest.status === 'ready') savedModulesEnabled = fieldsFromView(latest).modulesEnabled
          throw new Error(t('settings.saveRejected'))
        }
        settings.saved()
        savedModulesEnabled = modulesEnabled
        invalidate()
        if (draftVersion === version) void load({ silent: true })
      } catch (error) {
        if (disposed || fields.modulesEnabled !== modulesEnabled) return
        publishFields({ ...fields, modulesEnabled: savedModulesEnabled })
        showNotice('error', errorMessage(error))
      }
    })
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
    drafts: editorDrafts, modules: () => meta.modules, changed: publishDrafts, markDeclared: markModuleDeclared,
    enqueue: enqueueRuleTask, actions: moduleActions,
    reconcileRules,
  })

  function getSnapshot(): GlobalWorkspaceStore {
    return currentSnapshot ??= {
      editorDrafts,
      mountEditor,
      api,
      fields,
      getFields,
      subscribe,
      getDraftRevision,
      publishDrafts,
      meta,
      sectionDeclared,
      moduleContentRevision,
      loading,
      modelCatalog,
      modelReasoning,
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
      setModuleVariablesEnabled,
      saveModuleVariables,
      retryModuleVariablesPublication,
      toggle,
      createModuleCapability,
      removeModuleCapability,
      retryModuleCapability,
      createModule,
      moduleActions,
      createTemplateRule: templateWriter,
      dirtySwitches: fields.modulesEnabled !== savedModulesEnabled,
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
      loadSeq++
      metaSeq++
      listeners.clear()
      openEditors.clear()
      contexts.clear()
      consumers.clear()
    },
  }
}
