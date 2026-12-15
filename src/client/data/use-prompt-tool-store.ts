import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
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
import { shouldReloadAfterModuleSave } from './dirty-state.ts'
import { createWorkspaceInstructions } from './workspace-instructions.ts'
import { createInstructionPolicyState } from './instruction-editor.ts'
import { createParamEditor, type ParamEditorDependencies } from './param-editor.ts'
import { createSerialTaskQueue } from './save-queue.ts'
import { invalidateRules } from './rule-drafts.ts'
import { createWorkspaceDrafts } from './workspace-drafts.ts'
import { createTemplateRuleWriter } from './template-rule-writer.ts'
import { createModuleActions, type ModuleNameRefresh } from './module-actions.ts'
import { isVersionConflict, refreshOnly } from './resource-track.ts'
import type { ModuleVariableScope } from '../../shared/module-variables.ts'
import { createVariablesDraft, readVariablesDraft, retryModuleVariablesPublication as retryModuleVariablesPublicationRequest, saveModuleVariables as saveModuleVariablesRequest, type VariablesDraft } from './module-variables.ts'
import { canEditModule, moduleDeclares, ownsParamDraftKey, subjectDraftKey, MODULE_PENDING_MESSAGE, NO_SUBJECT_MESSAGE } from './module-subject.ts'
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
  rejected(): string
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

export function createPromptToolStore(api: PromptToolHostApi, settings: PromptToolSettingsTransport) {
  let active = false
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
    if (moduleId === undefined) throw new Error(NO_SUBJECT_MESSAGE)
    return task()
  })
  const enqueueRuleTask = <T,>(task: () => Promise<T>): Promise<T> => moduleSaveQueue.enqueue(task)
  const reconcileRules = () => {
    if (!active || !api.isConnected() || document.visibilityState !== 'visible') return
    for (const draft of editorDrafts.rules.values()) if (draft.pending) void draft.pending.read()
  }

  const showNotice = (kind: 'ok' | 'error', message: string) => {
    notice = message
    noticeKind = kind
    invalidate()
  }

  const clearNotice = () => {
    notice = ''
    invalidate()
  }

  const contexts = new Map<string | undefined, ReturnType<typeof createWorkspaceInstructions>>()
  const policyState = createInstructionPolicyState(() => contexts.forEach(context => context.changed()))
  const consumers = new Map<string | undefined, number>()
  const instructionsFor = (sessionId?: string) => {
    let context = contexts.get(sessionId)
    if (!context) { context = createWorkspaceInstructions(sessionId, showNotice, policyState, notify); contexts.set(sessionId, context) }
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
    const pending = readVariablesDraft(moduleId, draft, body => bridgeCall('moduleVariables', body, moduleId))
    invalidate()
    await pending
    invalidate()
    if (variablesScopes.get(moduleId) === scope && draft.error) showNotice('error', draft.error)
  }
  const ensureModuleVariables = (moduleId: string): void => {
    const scope = variablesScopes.get(moduleId) ?? 'module'
    const draft = variablesDraftFor(moduleId, scope)
    if (draft === undefined || draft.baseline !== undefined || draft.loading) return
    void refreshVariables(moduleId, scope)
  }
  const setModuleVariablesScope = (moduleId: string, scope: ModuleVariableScope): void => {
    if ((variablesScopes.get(moduleId) ?? 'module') === scope) return
    variablesScopes.set(moduleId, scope)
    invalidate()
    void refreshVariables(moduleId, scope)
  }

  const loadModels = async (): Promise<void> => {
    const res = await bridgeCall('models')
    if (res.ok) setModelCatalog(res.value.modelCatalog ?? {})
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
      const res = await bridgeCall('modelReasoning', { provider, model })
      if (!res.ok) return
      modelReasoning = { ...modelReasoning, [key]: res.value.reasoning }
      invalidate()
    })()
  }

  const load = async (options?: { silent?: boolean; sessionId?: string }) => {
    if (!active) return fields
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
        const boot = await bridgeCall('bootstrap', sessionId === undefined ? {} : { sessionId })
        if (seq !== loadSeq) return EMPTY_FIELDS
        if (!boot.ok) {
          showNotice('error', '读取配置失败：' + (boot.message ?? 'bootstrap unavailable'))
          return EMPTY_FIELDS
        }
        if (boot.meta !== undefined && metaRequest === metaSeq) publishMeta(boot.meta.meta)
        if (instructionEditor && policySnapshot && consumers.has(sessionId) && contexts.get(sessionId)?.editor === instructionEditor) {
          const policyRes = await bridgeCall('instructionsPolicy')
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
        if (seq === loadSeq && previousDraftVersion === draftVersion) showNotice('error', '读取失败：' + errorMessage(error))
        return EMPTY_FIELDS
      } finally {
        if (seq === loadSeq && !options?.silent) { loading = false; invalidate() }
      }
    })()
    loadInFlight = operation
    try { return await operation } finally { loadInFlight = undefined }
  }

  const openWorkspace = async (sessionId?: string) => {
    const context = instructionsFor(sessionId)
    consumers.set(sessionId, (consumers.get(sessionId) ?? 0) + 1)
    if (!hasLoaded) await load({ sessionId })
    if (active && consumers.has(sessionId)) await context.ensure()
  }

  const releaseInstructions = (sessionId?: string) => {
    const count = consumers.get(sessionId) ?? 0
    if (count > 1) { consumers.set(sessionId, count - 1); return }
    consumers.delete(sessionId)
    const context = contexts.get(sessionId)
    if (context?.hasDraft()) context.invalidate()
    else contexts.delete(sessionId)
  }

  const setActive = (next: boolean) => {
    if (disposed || active === next) return
    active = next
    if (!active) return
    reconcileRules()
    void loadModels()
  }

  const paramDeps: ParamEditorDependencies = {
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
      showNotice('error', NO_SUBJECT_MESSAGE)
      return false
    }
    const scope = variablesScopes.get(moduleId) ?? 'module'
    const draft = variablesDraftFor(moduleId, scope)
    if (draft === undefined) {
      showNotice('error', NO_SUBJECT_MESSAGE)
      return false
    }
    if (draft.baseline === undefined) {
      showNotice('error', MODULE_PENDING_MESSAGE)
      return false
    }
    const previousValues = draft.variables
    const desired = { variables: { ...(next ?? draft.variables) }, enabled: enabledOverride ?? draft.enabled }
    return enqueueModuleTask(moduleId, async () => {
      const baseline = draft.baseline
      if (!baseline) throw new Error(MODULE_PENDING_MESSAGE)
      draft.saving = true
      invalidate()
      try {
        const res = await saveModuleVariablesRequest(moduleId, baseline, desired, body => bridgeCall('moduleVariables', body, moduleId))
        draft.baseline = res.baseline
        if (next !== undefined && draft.variables === previousValues) draft.variables = { ...next }
        draft.error = res.publicationError ?? ''
        if ((variablesScopes.get(moduleId) ?? 'module') === scope) showNotice(res.publicationError ? 'error' : 'ok', res.publicationError ?? '变量已保存')
        return !res.publicationError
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
      showNotice('error', NO_SUBJECT_MESSAGE)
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
      const result = await retryModuleVariablesPublicationRequest(moduleId, draft.baseline, body => bridgeCall('moduleVariables', body, moduleId))
      draft.baseline = result.baseline
      draft.error = result.publicationError ?? ''
      invalidate()
      if ((variablesScopes.get(moduleId) ?? 'module') === scope) showNotice(result.publicationError ? 'error' : 'ok', result.publicationError ?? '变量发布已完成')
      return !result.publicationError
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
          throw new Error(settings.rejected())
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

  const changeModuleCapability = (moduleId: string, action: 'create' | 'remove', id: string): Promise<{ ok: boolean; publication?: { pending: boolean; error?: string } }> => {
    if (!editableSubject(moduleId)) {
      showNotice('error', NO_SUBJECT_MESSAGE)
      return Promise.resolve({ ok: false })
    }
    return moduleSaveQueue.enqueue(async () => {
      const result = await bridgeCall('moduleCapability', { action, capabilityId: id, expectedModuleId: moduleId }, moduleId)
      if (!result.ok) {
        showNotice('error', '引擎能力变更失败：' + (result.message ?? 'settings bridge unavailable'))
        return { ok: false }
      }
      const publication = readPublication(result.value)
      await load({ silent: true })
      showNotice(publication.pending ? 'error' : 'ok', publication.error ?? (action === 'remove' ? '已移除引擎能力：' + id : '已装配引擎能力：' + id))
      return { ok: true, publication }
    })
  }
  const retryModuleCapability = (moduleId: string): Promise<{ ok: boolean; publication?: { pending: boolean; error?: string } }> => {
    if (!editableSubject(moduleId)) {
      showNotice('error', NO_SUBJECT_MESSAGE)
      return Promise.resolve({ ok: false })
    }
    return moduleSaveQueue.enqueue(async () => {
      const result = await bridgeCall('moduleCapability', refreshOnly(moduleId), moduleId)
      if (!result.ok) {
        showNotice('error', '能力发布重试失败：' + (result.message ?? 'settings bridge unavailable'))
        return { ok: false }
      }
      const publication = readPublication(result.value)
      showNotice(publication.pending ? 'error' : 'ok', publication.error ?? '能力发布已完成')
      await load({ silent: true })
      return { ok: true, publication }
    })
  }
  const createModuleCapability = (moduleId: string, id: string) => changeModuleCapability(moduleId, 'create', id)
  const removeModuleCapability = (moduleId: string, id: string) => changeModuleCapability(moduleId, 'remove', id)

  const refreshModules = async (nameChange?: ModuleNameRefresh): Promise<boolean> => {
    if (nameChange !== undefined) {
      const draft = editorDrafts.rules.get(nameChange.moduleId)
      if (draft !== undefined) { invalidateRules(draft, 'settings'); publishDrafts(nameChange.moduleId) }
    }
    const seq = ++metaSeq
    const result = await bridgeCall('meta')
    if (seq !== metaSeq || !result.ok) return false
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
  const moduleActions = createModuleActions({ enqueue: enqueueRuleTask, refresh: refreshModules, changed: notify })
  const createModule = (): Promise<string | undefined> => {
    return moduleActions.create().then(result => {
      if (!result.ok) { showNotice('error', result.message ?? '新建模块失败'); return undefined }
      if (result.refreshError !== undefined) showNotice('error', '模块已创建，但列表刷新失败；请重新打开工作台，不要重复创建。')
      return result.value.id
    })
  }
  const templateWriter = createTemplateRuleWriter({
    drafts: editorDrafts, modules: () => meta.modules, changed: publishDrafts, markDeclared: markModuleDeclared,
    enqueue: enqueueRuleTask, actions: moduleActions,
    reconcileRules,
  })

  function getSnapshot(): GlobalWorkspaceStore {
    return currentSnapshot ??= {
      editorDrafts,
      api,
      fields,
      getFields,
      subscribe,
      getDraftRevision,
      publishDrafts,
      meta,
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
      ensureModuleParams: paramEditor.ensureModuleParams,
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
      ensureModuleVariables,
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
    getSnapshot, subscribe, setActive,
    dispose() {
      disposed = true
      active = false
      loadSeq++
      metaSeq++
      listeners.clear()
      contexts.clear()
      consumers.clear()
    },
  }
}
