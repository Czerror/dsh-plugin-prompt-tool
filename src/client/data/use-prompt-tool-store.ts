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
import { createWorkspaceDrafts, paramsDirty } from './workspace-drafts.ts'
import { createTemplateRuleWriter } from './template-rule-writer.ts'
import { createModuleActions, type ModuleNameRefresh } from './module-actions.ts'
import { refreshOnly, type Publication } from './resource-track.ts'
import { createWorkspaceModels } from './workspace-models.ts'
import { createWorkspaceVariables } from './workspace-variables.ts'
import type { VariablesDraft } from './module-variables.ts'
import { createModuleConfigOrderSession } from './use-module-config-order.ts'
import { canEditModule, moduleDeclares, ownsParamDraftKey } from './module-subject.ts'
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

function coalesceRefresh(run: (current: () => boolean) => Promise<void>) {
  let running = false
  let pending = false
  return () => {
    pending = true
    if (running) return
    running = true
    queueMicrotask(async () => {
      try {
        while (pending) {
          pending = false
          await run(() => !pending)
        }
      } finally { running = false }
    })
  }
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
  const models = createWorkspaceModels(t, invalidate)
  const visible = () => consumers.size > 0 && (typeof document === 'undefined' || document.visibilityState === 'visible')
  const refreshModels = coalesceRefresh(async () => {
    if (visible() && models.refreshPending) await models.loadModels()
  })
  const requestModels = (catalog?: Record<string, string[]>) => {
    models.request(catalog)
    if (models.refreshPending) refreshModels()
  }
  const moduleOrder = createModuleConfigOrderSession({ t, request: body => bridgeCall(t, 'moduleConfigOrder', body) })
  let pendingCapabilityRemovals = new Map<string, Publication>()
  let hostDefaultModel: HostDefaultModel | undefined
  let meta = EMPTY_META
  let moduleContentRevision = 0
  const publishMeta = (next: EngineMeta, refreshContents = true) => {
    meta = next
    if (pendingCapabilityRemovals.size) {
      pendingCapabilityRemovals = new Map([...pendingCapabilityRemovals].filter(([id]) => assembledModule(id)))
    }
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
  const editableSubject = (moduleId: string): boolean =>
    canEditModule(meta.modules, moduleId)
  const assembledModule = (moduleId: string): boolean =>
    (meta.modules ?? []).some((module) => module.id === moduleId)
  const sectionDeclared = (moduleId: string, ...sections: readonly string[]): boolean =>
    moduleDeclares(meta.modules, moduleId, ...sections,
      ...(sections.includes('params') || sections.includes('layerSettings') ? ['modules', 'capabilities', 'moduleConfigs'] : [])) !== false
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
  let commandPending = false
  let draftVersion = 0
  const edited = () => { draftVersion++; invalidate(); publishDrafts() }
  const enqueueRuleTask = <T,>(task: () => Promise<T>): Promise<T> => moduleSaveQueue.enqueue(task)
  const reconcileRules = () => {
    if (!visible() || !api.isConnected()) return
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
  const readPolicy = () => bridgeCall(t, 'instructionsPolicy')
  const policyState = createInstructionPolicyState(() => contexts.forEach(context => context.changed()))
  const instructionsFor = (sessionId?: string) => {
    let context = contexts.get(sessionId)
    if (!context) { context = createWorkspaceInstructions(sessionId, showNotice, policyState, notify, t); contexts.set(sessionId, context) }
    return context
  }

  const variables = createWorkspaceVariables({
    t, editorDrafts, mountEditor, publishDrafts, editableSubject, sectionDeclared,
    enqueue: enqueueRuleTask, invalidate, edited, showPublication, showNotice,
    openEditors, wasFailed: draft => failedVariableSave === draft,
  })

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
          const policyRes = await readPolicy()
          if (seq !== loadSeq) return
          if (instructionEditor.getPool() === instructionSnapshot && contexts.get(sessionId)?.editor === instructionEditor) {
            contexts.get(sessionId)!.ingest({ instructions: boot.instructions, promptConfigs: boot.promptConfigs, policyResult: policyRes, expectPolicy: policySnapshot })
          }
        }
        if (previousDraftVersion !== draftVersion) return
        hostDefaultModel = boot.hostDefaultModel
        if (hasLoaded) requestModels(boot.modelCatalog)
        if (boot.globalParams !== undefined) paramEditor.applyGlobal(boot.globalParams)
        paramEditor.reloadModules()
        const pendingPublication = variables.reconcile(assembledModule)
        for (const rulesDraft of editorDrafts.rules.values()) {
          if (rulesDraft.busy === undefined && !rulesDraft.pending) invalidateRules(rulesDraft, 'all')
        }
        publishDrafts()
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
      requestModels()
      if (commandPending) refreshAfterCommand()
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
    edited,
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

  const commitCapability = (moduleId: string, change?: { action: 'create' | 'remove'; capabilityId: string }) => {
    if (!editableSubject(moduleId)) {
      showNotice('error', t('store.noSubject'))
      return Promise.resolve({ ok: false })
    }
    return moduleSaveQueue.enqueue(async () => {
      const body = change ? { ...change, expectedModuleId: moduleId } : refreshOnly(moduleId)
      const result = await bridgeCall(t, 'moduleCapability', body, moduleId)
      if (!result.ok) {
        showNotice('error', t(change ? 'store.capabilityChangeFailed' : 'store.capabilityPublishFailed',
          { reason: result.message ?? t('store.bridgeUnavailable') }))
        return { ok: false }
      }
      const publication = readPublication(result.value)
      const removed = change?.action === 'remove'
      pendingCapabilityRemovals = new Map(pendingCapabilityRemovals)
      if (!publication.pending) pendingCapabilityRemovals.delete(moduleId)
      else if (removed || pendingCapabilityRemovals.has(moduleId)) pendingCapabilityRemovals.set(moduleId, publication)
      if (change) await load({ silent: true })
      showPublication(publication, change
        ? t(removed ? 'store.capabilityRemoved' : 'store.capabilityAdded', { id: change.capabilityId })
        : t('publication.done'))
      return { ok: true, publication }
    })
  }
  const createModuleCapability = (moduleId: string, id: string) => commitCapability(moduleId, { action: 'create', capabilityId: id })
  const removeModuleCapability = (moduleId: string, id: string) => commitCapability(moduleId, { action: 'remove', capabilityId: id })
  const retryModuleCapability = (moduleId: string) => commitCapability(moduleId)

  const refreshModules = async (nameChange?: ModuleNameRefresh, resuming?: () => boolean): Promise<boolean> => {
    if (nameChange !== undefined) {
      const draft = editorDrafts.rules.get(nameChange.moduleId)
      if (draft !== undefined) { invalidateRules(draft, 'settings'); publishDrafts(nameChange.moduleId) }
    }
    const seq = ++metaSeq
    const result = await bridgeCall(t, 'meta')
    if (seq !== metaSeq || !result.ok) return false
    if (resuming) {
      if (!resuming() || !visible() || !api.isConnected()) return false
      if (commandPending || !deepEqual(meta, result.value.meta)) publishMeta(result.value.meta)
      commandPending = false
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
      return variables.port.reloadModuleVariables(moduleId)
    },
    enqueue: enqueueRuleTask, actions: moduleActions,
    reconcileRules,
  })

  const refreshAfterCommand = coalesceRefresh(async current => {
    if (loadInFlight) await loadInFlight
    if (visible() && api.isConnected() && hasLoaded && commandPending) await refreshModules(undefined, current)
  })

  const resumeWorkspace = coalesceRefresh(async current => {
    if (!visible() || !api.isConnected() || !hasLoaded || loadInFlight) return
    const reads = []
    let policy: ReturnType<typeof readPolicy> | undefined
    const sharedPolicy = () => policy ??= readPolicy()
    for (const sessionId of consumers.keys()) {
      const context = contexts.get(sessionId)
      if (!context || context.editor.getPool().drafts.some(draft => draft.saving)) continue
      context.invalidate()
      reads.push(context.ensure(sharedPolicy))
    }
    await Promise.all([...reads, refreshModules(undefined, current)])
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
      ...models.snapshot(),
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
      moduleOrder,
      ...variables.port,
      pendingCapabilityRemovals,
      createModuleCapability,
      removeModuleCapability,
      retryModuleCapability,
      createModule,
      moduleActions,
      createTemplateRule: templateWriter,
    }
  }
  return {
    getSnapshot, subscribe,
    commandExecuted() {
      if (!hasLoaded && !loadInFlight) return
      commandPending = true
      for (const [id, draft] of editorDrafts.params) {
        if (!openEditors.has(draft) && !paramsDirty(draft) && !draft.publicationPending && !paramDeps.hasRawDraft(id)) draft.loaded = false
      }
      refreshAfterCommand()
    },
    connectionReset() {
      models.reset()
      if (!visible()) return
      reconcileRules()
      refreshModels()
    },
    visibilityChanged() {
      if (!visible() || !api.isConnected()) return
      reconcileRules()
      if (models.refreshPending) refreshModels()
      resumeWorkspace()
    },
    dispose() {
      disposed = true
      clearTimeout(noticeTimer)
      loadSeq++
      metaSeq++
      models.dispose()
      moduleOrder.dispose()
      listeners.clear()
      openEditors.clear()
      contexts.clear()
      consumers.clear()
    },
  }
}
