import { useCallback, useEffect, useRef, useState } from 'react'
import type { SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { EngineMeta } from '../prompt-tool-types.ts'
import type { PromptToolHostApi } from './host-api.ts'
import { bridgeCall, errorMessage } from './bridge-client.ts'
import { readPublication } from '../../shared/publication.ts'
import {
  EMPTY_FIELDS,
  EMPTY_META,
  type Fields,
  type HostDefaultModel,
} from './prompt-tool-fields.ts'
import { bridgeViewFromBoot, fieldsFromView } from './prompt-tool-view.ts'
import {
  EMPTY_SWITCHES,
  shouldReloadAfterModuleSave,
  snapshotSwitches,
  switchesEqual,
  type SwitchSnapshot,
} from './dirty-state.ts'
import { createWorkspaceInstructions } from './workspace-instructions.ts'
import { createInstructionPolicyState } from './instruction-editor.ts'
import { createParamEditor, type ParamEditor, type ParamEditorDependencies } from './param-editor.ts'
import { createSerialTaskQueue } from './save-queue.ts'
import { createWorkspaceDrafts } from './workspace-drafts.ts'
import { createTemplateRuleWriter } from './template-rule-writer.ts'
import { capabilityRefreshBody, createModuleActions, type ModuleNameRefresh } from './module-actions.ts'
import type { ModuleVariableRevisions, ModuleVariableScope } from '../../shared/module-variables.ts'
import { createVariablesDraft, readVariablesDraft, retryModuleVariablesPublication as retryModuleVariablesPublicationRequest, saveModuleVariables as saveModuleVariablesRequest, type VariablesDraft } from './module-variables.ts'
import { canEditModule, moduleDeclares, ownsParamDraftKey, subjectDraftKey, MODULE_PENDING_MESSAGE, NO_SUBJECT_MESSAGE } from './module-subject.ts'
import { modulesEnabledOps } from '../../shared/module-settings.ts'
import { modelChoiceValue } from './model-choice.ts'
import type { BridgeResponse, ModelReasoningView } from '../../shared/bridge-contract.ts'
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
  ensure: () => Promise<void>
  mutate: (ops: SettingsPathOpView[], expectedRevision?: number) => Promise<void>
}

export type SwitchKey = 'modulesEnabled'

import type { ModuleVariablesView } from './module-variables.ts'
export type { ModuleVariablesView }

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

function waitForScope(scope: ConfigForm<Record<string, unknown>>): Promise<ConfigFormSnapshot<Record<string, unknown>>> {
  const current = scope.getSnapshot()
  if (current.status !== 'loading') return Promise.resolve(current)
  return new Promise((resolve) => {
    let settled = false
    const dispose = scope.subscribe(() => {
      const next = scope.getSnapshot()
      if (next.status === 'loading') return
      if (settled) return
      settled = true
      dispose()
      resolve(next)
    })
    setTimeout(() => {
      if (settled) return
      settled = true
      dispose()
      resolve(scope.getSnapshot())
    }, 5000)
  })
}

export function usePromptToolStore(api: PromptToolHostApi, settings: PromptToolSettingsTransport, active = true): GlobalWorkspaceStore {
  const activeRef = useRef(active)
  activeRef.current = active
  const editorDrafts = useRef(createWorkspaceDrafts()).current
  const [modelCatalog, setModelCatalog] = useState<Record<string, string[]>>({})
  const [modelReasoning, setModelReasoning] = useState<Record<string, ModelReasoningView>>({})
  const [hostDefaultModel, setHostDefaultModel] = useState<HostDefaultModel | undefined>(undefined)
  const [fields, setFields] = useState<Fields>(EMPTY_FIELDS)
  const [{ meta, moduleContentRevision }, setModuleFacts] = useState({ meta: EMPTY_META, moduleContentRevision: 0 })
  const metaRef = useRef<EngineMeta>(EMPTY_META)
  const publishMeta = useCallback((next: EngineMeta, refreshContents = true) => {
    metaRef.current = next
    setModuleFacts(current => ({ meta: next, moduleContentRevision: current.moduleContentRevision + Number(refreshContents) }))
  }, [])
  const markModuleDeclared = useCallback((moduleId: string, section: string): void => {
    const current = metaRef.current
    const modules = current.modules
    const module = modules?.find(candidate => candidate.id === moduleId)
    if (module === undefined || modules === undefined) return
    if (module.declares?.includes(section) === true) return
    publishMeta({ ...current, modules: modules.map(candidate => candidate.id === moduleId
      ? { ...candidate, declares: [...(candidate.declares ?? []), section] }
      : candidate) })
  }, [publishMeta])
  const [savedSwitches, setSavedSwitches] = useState<SwitchSnapshot>(EMPTY_SWITCHES)
  const variablesScopesRef = useRef(new Map<string, ModuleVariableScope>())
  const [, publishSubject] = useState(0)
  const editableSubject = useCallback((moduleId: string): boolean =>
    canEditModule({ modulesEnabled: fieldsRef.current.modulesEnabled }, metaRef.current.modules, moduleId), [])
  const assembledModule = useCallback((moduleId: string): boolean =>
    (metaRef.current.modules ?? []).some((module) => module.id === moduleId), [])
  const sectionDeclared = useCallback((moduleId: string, ...sections: readonly string[]): boolean =>
    moduleDeclares(metaRef.current.modules, moduleId, ...sections,
      ...(sections.includes('params') || sections.includes('layerSettings') ? ['modules', 'moduleConfigs'] : [])) !== false, [])
  const variablesDraftFor = useCallback((moduleId: string | undefined, scope: ModuleVariableScope): VariablesDraft | undefined => {
    const key = subjectDraftKey(moduleId, scope)
    if (key === undefined) return undefined
    const retained = editorDrafts.variables.get(key)
    if (retained !== undefined) return retained
    const created = createVariablesDraft(scope)
    editorDrafts.variables.set(key, created)
    return created
  }, [editorDrafts])
  const [loading, setLoading] = useState(false)
  const [notice, setNotice] = useState('')
  const [noticeKind, setNoticeKind] = useState<'ok' | 'error'>('ok')
  const fieldsRef = useRef<Fields>(EMPTY_FIELDS)
  const fieldsListenersRef = useRef(new Set<() => void>())
  const publishFields = useCallback((next: Fields) => {
    fieldsRef.current = next
    setFields(next)
    for (const listener of fieldsListenersRef.current) listener()
  }, [])
  const getFields = useCallback(() => fieldsRef.current, [])
  const subscribeFields = useCallback((listener: () => void) => {
    fieldsListenersRef.current.add(listener)
    return () => { fieldsListenersRef.current.delete(listener) }
  }, [])
  const draftListenersRef = useRef(new Map<() => void, string | undefined>())
  const draftRevisionRef = useRef(0)
  const moduleDraftRevisions = useRef(new Map<string, number>()).current
  const draftInvalidationRef = useRef(0)
  const getDraftRevision = useCallback((moduleId?: string) => moduleId === undefined
    ? draftRevisionRef.current : draftInvalidationRef.current + (moduleDraftRevisions.get(moduleId) ?? 0), [moduleDraftRevisions])
  const publishDrafts = useCallback((moduleId?: string) => {
    draftRevisionRef.current += 1
    if (moduleId === undefined) draftInvalidationRef.current += 1
    else moduleDraftRevisions.set(moduleId, (moduleDraftRevisions.get(moduleId) ?? 0) + 1)
    for (const [listener, target] of draftListenersRef.current) {
      if (moduleId === undefined || target === undefined || target === moduleId) listener()
    }
  }, [moduleDraftRevisions])
  const subscribeDrafts = useCallback((listener: () => void, moduleId?: string) => {
    draftListenersRef.current.set(listener, moduleId)
    return () => { draftListenersRef.current.delete(listener) }
  }, [])

  const revisionRef = useRef<number | undefined>(undefined)
  const saveQueueRef = useRef(createSerialTaskQueue())
  const moduleSaveQueueRef = useRef(createSerialTaskQueue())
  const loadSeqRef = useRef(0)
  const metaSeqRef = useRef(0)
  const loadInFlightRef = useRef<Promise<Fields>>(undefined)
  const hasLoadedRef = useRef(false)
  const draftVersionRef = useRef(0)
  const paramEditorRef = useRef<{ editor: ParamEditor; deps: ParamEditorDependencies }>(undefined)
  const setModuleVariables = useCallback((moduleId: string, next: Record<string, string>) => {
    const draft = variablesDraftFor(moduleId, variablesScopesRef.current.get(moduleId) ?? 'module')
    if (draft === undefined) return
    draftVersionRef.current += 1
    draft.variables = next
    publishSubject(version => version + 1)
    publishDrafts()
  }, [publishDrafts, variablesDraftFor])
  const setModuleVariablesEnabled = useCallback((moduleId: string, next: boolean) => {
    if ((variablesScopesRef.current.get(moduleId) ?? 'module') !== 'module') return
    const draft = variablesDraftFor(moduleId, 'module')
    if (draft === undefined) return
    draftVersionRef.current += 1
    draft.enabled = next
    publishSubject(version => version + 1)
    publishDrafts()
  }, [publishDrafts, variablesDraftFor])
  const enqueueModuleTask = useCallback(<T,>(moduleId: string | undefined, task: () => Promise<T>): Promise<T> => moduleSaveQueueRef.current.enqueue(async () => {
    if (moduleId === undefined) throw new Error(NO_SUBJECT_MESSAGE)
    return task()
  }), [])
  const enqueueRuleTask = useCallback(<T,>(task: () => Promise<T>): Promise<T> => moduleSaveQueueRef.current.enqueue(task), [])
  const reconcileRules = useCallback(() => {
    if (!activeRef.current || !api.isConnected() || document.visibilityState !== 'visible') return
    for (const draft of editorDrafts.rules.values()) if (draft.pending) void draft.pending.read()
  }, [api, editorDrafts])

  const showNotice = useCallback((kind: 'ok' | 'error', message: string) => {
    setNotice(message)
    setNoticeKind(kind)
  }, [])

  const clearNotice = useCallback(() => {
    setNotice('')
  }, [])

  const contexts = useRef(new Map<string | undefined, ReturnType<typeof createWorkspaceInstructions>>()).current
  const [policyState] = useState(() => createInstructionPolicyState(() => contexts.forEach(context => context.changed())))
  const consumers = useRef(new Map<string | undefined, number>()).current
  const instructionsFor = useCallback((sessionId?: string) => {
    let context = contexts.get(sessionId)
    if (!context) { context = createWorkspaceInstructions(sessionId, showNotice, policyState); contexts.set(sessionId, context) }
    return context
  }, [contexts, policyState, showNotice])

  const refreshVariables = useCallback(async (moduleId: string, scope: ModuleVariableScope): Promise<void> => {
    const draft = variablesDraftFor(moduleId, scope)
    if (draft === undefined) return
    if (!sectionDeclared(moduleId, 'variables', 'variablesEnabled') && scope === 'module') {
      draft.baseline ??= { scope, variables: {}, enabled: true, revisions: {} as unknown as ModuleVariableRevisions }
      publishSubject(version => version + 1)
      return
    }
    const pending = readVariablesDraft(moduleId, draft, body => bridgeCall('moduleVariables', body, moduleId))
    publishSubject(version => version + 1)
    await pending
    publishSubject(version => version + 1)
    if (variablesScopesRef.current.get(moduleId) === scope && draft.error) showNotice('error', draft.error)
  }, [variablesDraftFor, sectionDeclared, showNotice])
  const ensureModuleVariables = useCallback((moduleId: string): void => {
    const scope = variablesScopesRef.current.get(moduleId) ?? 'module'
    const draft = variablesDraftFor(moduleId, scope)
    if (draft === undefined || draft.baseline !== undefined || draft.loading) return
    void refreshVariables(moduleId, scope)
  }, [refreshVariables, variablesDraftFor])
  const setModuleVariablesScope = useCallback((moduleId: string, scope: ModuleVariableScope): void => {
    if ((variablesScopesRef.current.get(moduleId) ?? 'module') === scope) return
    variablesScopesRef.current.set(moduleId, scope)
    publishSubject(version => version + 1)
    void refreshVariables(moduleId, scope)
  }, [refreshVariables])

  const loadModels = useCallback(async (refresh = false): Promise<void> => {
    const res = refresh ? await bridgeCall('models', { refresh: true }) : await bridgeCall('models')
    if (res.ok) setModelCatalog(res.value.modelCatalog ?? {})
  }, [])

  const reasoningRequestedRef = useRef(new Set<string>())
  const ensureModelReasoning = useCallback((provider: string, model: string): void => {
    if (provider.length === 0 || model.length === 0) return
    const key = modelChoiceValue(provider, model)
    if (reasoningRequestedRef.current.has(key)) return
    reasoningRequestedRef.current.add(key)
    void (async () => {
      const res = await bridgeCall('modelReasoning', { provider, model })
      if (!res.ok) return
      setModelReasoning((previous) => ({ ...previous, [key]: res.value.reasoning }))
    })()
  }, [])

  const applyView = useCallback((res: BridgeResponse<'bootstrap'>): Fields => {
    setModelCatalog(res.ok ? res.modelCatalog ?? {} : {})
    setHostDefaultModel(res.ok ? res.hostDefaultModel : undefined)
    const next = fieldsFromView(res)
    publishFields(next)
    setSavedSwitches(snapshotSwitches(next))
    if (res.ok && revisionRef.current === undefined) revisionRef.current = res.value.revision
    return next
  }, [])

  const load = useCallback(async (options?: { silent?: boolean; sessionId?: string }) => {
    if (!activeRef.current) return fieldsRef.current
    if (loadInFlightRef.current) return loadInFlightRef.current
    const operation = (async (): Promise<Fields> => {
    const seq = ++loadSeqRef.current
    const metaSeq = ++metaSeqRef.current
    const draftVersion = draftVersionRef.current
    const sessionId = options?.sessionId
    const instructionEditor = contexts.get(sessionId)?.editor
    if (!options?.silent) setLoading(true)
    try {
      const instructionSnapshot = instructionEditor?.getPool()
      const policySnapshot = instructionEditor?.getPolicy()
      const boot = await bridgeCall('bootstrap', sessionId === undefined ? {} : { sessionId })
      if (seq !== loadSeqRef.current) return EMPTY_FIELDS
      if (!boot.ok) {
        showNotice('error', '读取配置失败：' + (boot.message ?? 'bootstrap unavailable'))
        return EMPTY_FIELDS
      }
      if (boot.meta !== undefined && metaSeq === metaSeqRef.current) publishMeta(boot.meta.meta as unknown as EngineMeta)
      if (instructionEditor && policySnapshot && consumers.has(sessionId) && contexts.get(sessionId)?.editor === instructionEditor) {
        const policyRes = await bridgeCall('instructionsPolicy')
        if (seq !== loadSeqRef.current) return EMPTY_FIELDS
        if (instructionEditor.getPool() === instructionSnapshot && contexts.get(sessionId)?.editor === instructionEditor) {
          contexts.get(sessionId)!.ingest({ instructions: boot.instructions, promptConfigs: boot.promptConfigs, policyResult: policyRes, expectPolicy: policySnapshot })
        }
      }
      const fieldsChanged = draftVersionRef.current !== draftVersion
      if (!fieldsChanged) {
        applyView(bridgeViewFromBoot(boot))
        if (boot.globalParams !== undefined) paramEditorRef.current!.editor.applyGlobal(boot.globalParams)
      }
      if (fieldsChanged) return fieldsRef.current
      paramEditorRef.current!.editor.reloadModules()
      for (const moduleId of variablesScopesRef.current.keys()) {
        if (!assembledModule(moduleId)) variablesScopesRef.current.delete(moduleId)
      }
      for (const rulesDraft of editorDrafts.rules.values()) {
        if (rulesDraft.loaded && rulesDraft.busy === undefined && !rulesDraft.pending) rulesDraft.loaded = false
      }
      publishDrafts()
      const pendingPublication = [...variablesScopesRef.current].flatMap(([moduleId, scope]) => {
        const draft = variablesDraftFor(moduleId, scope)
        return draft?.error ?? draft?.baseline?.publicationError ?? []
      })[0]
      if (pendingPublication) showNotice('error', pendingPublication)
      else clearNotice()
      hasLoadedRef.current = true
      return fieldsRef.current
    } catch (error) {
      if (seq === loadSeqRef.current && draftVersionRef.current === draftVersion) showNotice('error', '读取失败：' + errorMessage(error))
      return EMPTY_FIELDS
    } finally {
      if (seq === loadSeqRef.current && !options?.silent) setLoading(false)
    }
    })()
    loadInFlightRef.current = operation
    try { return await operation } finally { loadInFlightRef.current = undefined }
  }, [applyView, assembledModule, clearNotice, consumers, contexts, editorDrafts, publishDrafts, showNotice, variablesDraftFor])

  const openWorkspace = useCallback(async (sessionId?: string) => {
    const context = instructionsFor(sessionId)
    consumers.set(sessionId, (consumers.get(sessionId) ?? 0) + 1)
    if (!hasLoadedRef.current) await load({ sessionId })
    if (activeRef.current && consumers.has(sessionId)) await context.ensure()
  }, [consumers, instructionsFor, load])

  const releaseInstructions = useCallback((sessionId?: string) => {
    const count = consumers.get(sessionId) ?? 0
    if (count > 1) { consumers.set(sessionId, count - 1); return }
    consumers.delete(sessionId)
    const context = contexts.get(sessionId)
    if (context?.hasDraft()) context.invalidate()
    else contexts.delete(sessionId)
  }, [consumers, contexts])

  useEffect(() => {
    if (!active) return
    reconcileRules()
    void loadModels()
  }, [active, loadModels, reconcileRules])


  useEffect(() => { reasoningRequestedRef.current.clear() }, [modelCatalog])

  const refreshRevision = useCallback(async () => {
    try {
      await settings.ensure()
      const snapshot = await waitForScope(settings.scope)
      if (snapshot.revision !== undefined) revisionRef.current = snapshot.revision
    } catch {
    }
  }, [settings])

  const patch = useCallback((partial: Partial<Omit<Fields, 'instructionCards'>>) => {
    draftVersionRef.current += 1
    const next: Fields = { ...fieldsRef.current, ...partial }
    publishFields(next)
  }, [publishFields])


  const enqueueSave = useCallback((ops: SettingsPathOpView[], okMessage: string | undefined, onSaved: () => void, setBusy?: (busy: boolean) => void): Promise<boolean> => {
    setBusy?.(true)
    return saveQueueRef.current.enqueue(async () => {
      try {
        await settings.mutate(ops, revisionRef.current)
        revisionRef.current = settings.scope.getSnapshot().revision
        onSaved()
        if (okMessage) showNotice('ok', okMessage)
        return true
      } catch (error) {
        const message = errorMessage(error)
        if (/expected revision|changed since it was read/i.test(message)) {
          try {
            await settings.mutate(ops)
            revisionRef.current = settings.scope.getSnapshot().revision
            onSaved()
            if (okMessage) showNotice('ok', okMessage)
            return true
          } catch (retryError) {
            await refreshRevision()
            showNotice('error', '保存失败：' + errorMessage(retryError) + '（已刷新配置版本，可重试）')
          }
        } else {
          await refreshRevision()
          showNotice('error', '保存失败：' + message + '（已刷新配置版本，可重试）')
        }
        return false
      } finally {
        setBusy?.(false)
      }
    })
  }, [refreshRevision, settings, showNotice])

  const savedSwitchesRef = useRef(savedSwitches)
  savedSwitchesRef.current = savedSwitches

  const persistSwitches = useCallback((onSaved?: () => void): Promise<boolean> => {
    const savedSnapshot = snapshotSwitches(fieldsRef.current)
    return enqueueSave(
      modulesEnabledOps(fieldsRef.current.modulesEnabled),
      undefined,
      () => {
        setSavedSwitches(savedSnapshot)
        onSaved?.()
      },
    )
  }, [enqueueSave])

  const paramDeps: ParamEditorDependencies = {
    isPresent: assembledModule,
    declares: moduleId => sectionDeclared(moduleId, 'params', 'layerSettings'),
    canEdit: editableSubject,
    globalEnabled: () => fieldsRef.current.modulesEnabled,
    hasRawDraft: moduleId => [...editorDrafts.fields].some(([key, field]) => ownsParamDraftKey(key, moduleId) && (field.text !== field.source || field.error !== '')),
    enqueue: task => moduleSaveQueueRef.current.enqueue(task),
    changed: () => publishSubject(version => version + 1),
    edited: () => {
      draftVersionRef.current += 1
      publishSubject(version => version + 1)
      publishDrafts()
    },
    showNotice,
    prepareRefresh: scope => {
      if (scope === 'global') return async () => { await load({ silent: true }) }
      const draftVersion = draftVersionRef.current
      const noUnsavedDrafts = ![...contexts.values()].some(context => context.hasDraft())
      return async () => {
        if (shouldReloadAfterModuleSave(draftVersion, draftVersionRef.current, noUnsavedDrafts)) await load({ silent: true })
      }
    },
  }
  if (paramEditorRef.current === undefined) paramEditorRef.current = { editor: createParamEditor(paramDeps), deps: paramDeps }
  else Object.assign(paramEditorRef.current.deps, paramDeps)
  const paramEditor = paramEditorRef.current.editor

  const saveModuleVariables = useCallback(async (moduleId: string, next?: Record<string, string>, enabledOverride?: boolean): Promise<boolean> => {
    if (!editableSubject(moduleId)) {
      showNotice('error', NO_SUBJECT_MESSAGE)
      return false
    }
    const scope = variablesScopesRef.current.get(moduleId) ?? 'module'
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
      publishSubject(version => version + 1)
      try {
        const res = await saveModuleVariablesRequest(moduleId, baseline, desired, body => bridgeCall('moduleVariables', body, moduleId))
        draft.baseline = res.baseline
        if (next !== undefined && draft.variables === previousValues) draft.variables = { ...next }
        draft.error = res.publicationError ?? ''
        if ((variablesScopesRef.current.get(moduleId) ?? 'module') === scope) showNotice(res.publicationError ? 'error' : 'ok', res.publicationError ?? '变量已保存')
        return !res.publicationError
      } finally { draft.saving = false; publishSubject(version => version + 1); publishDrafts() }
    }).catch(error => {
      draft.error = errorMessage(error)
      if ((variablesScopesRef.current.get(moduleId) ?? 'module') === scope) showNotice('error', draft.error)
      return false
    })
  }, [editableSubject, enqueueModuleTask, publishDrafts, showNotice, variablesDraftFor])

  const retryModuleVariablesPublication = useCallback(async (moduleId: string): Promise<boolean> => {
    if (!editableSubject(moduleId)) {
      showNotice('error', NO_SUBJECT_MESSAGE)
      return false
    }
    const scope = variablesScopesRef.current.get(moduleId) ?? 'module'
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
      publishSubject(version => version + 1)
      if ((variablesScopesRef.current.get(moduleId) ?? 'module') === scope) showNotice(result.publicationError ? 'error' : 'ok', result.publicationError ?? '变量发布已完成')
      return !result.publicationError
    }).catch(error => { showNotice('error', errorMessage(error)); return false })
  }, [editableSubject, enqueueModuleTask, refreshVariables, showNotice, variablesDraftFor])

  const moduleVariables = useCallback((moduleId: string): ModuleVariablesView => {
    const scope = variablesScopesRef.current.get(moduleId) ?? 'module'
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
  }, [variablesDraftFor])

  const toggle = useCallback(() => {
    patch({ modulesEnabled: !fieldsRef.current.modulesEnabled })
    void persistSwitches(() => { void load({ silent: true }) })
  }, [patch, persistSwitches, load])

  const changeModuleCapability = useCallback((moduleId: string, action: 'create' | 'create-recipe' | 'remove', id: string): Promise<{ ok: boolean; publication?: { pending: boolean; error?: string } }> => {
    if (!editableSubject(moduleId)) {
      showNotice('error', NO_SUBJECT_MESSAGE)
      return Promise.resolve({ ok: false })
    }
    return moduleSaveQueueRef.current.enqueue(async () => {
      const request = action === 'create-recipe' ? { action, recipeId: id } : { action, capabilityId: id }
      const result = await bridgeCall('moduleCapability', { ...request, expectedModuleId: moduleId }, moduleId)
      if (!result.ok) {
        showNotice('error', '引擎能力变更失败：' + (result.message ?? 'settings bridge unavailable'))
        return { ok: false }
      }
      const publication = readPublication(result.value)
      await load({ silent: true })
      showNotice(publication.pending ? 'error' : 'ok', publication.error ?? (action === 'remove' ? '已移除引擎能力：' + id : '已装配引擎能力：' + id))
      return { ok: true, publication }
    })
  }, [editableSubject, load, showNotice])
  const retryModuleCapability = useCallback((moduleId: string): Promise<{ ok: boolean; publication?: { pending: boolean; error?: string } }> => {
    if (!editableSubject(moduleId)) {
      showNotice('error', NO_SUBJECT_MESSAGE)
      return Promise.resolve({ ok: false })
    }
    return moduleSaveQueueRef.current.enqueue(async () => {
      const result = await bridgeCall('moduleCapability', capabilityRefreshBody(moduleId), moduleId)
      if (!result.ok) {
        showNotice('error', '能力发布重试失败：' + (result.message ?? 'settings bridge unavailable'))
        return { ok: false }
      }
      const publication = readPublication(result.value)
      showNotice(publication.pending ? 'error' : 'ok', publication.error ?? '能力发布已完成')
      await load({ silent: true })
      return { ok: true, publication }
    })
  }, [editableSubject, load, showNotice])
  const createModuleCapability = useCallback((moduleId: string, action: 'create' | 'create-recipe', id: string) => changeModuleCapability(moduleId, action, id), [changeModuleCapability])
  const removeModuleCapability = useCallback((moduleId: string, id: string) => changeModuleCapability(moduleId, 'remove', id), [changeModuleCapability])

  const refreshModules = useCallback(async (nameChange?: ModuleNameRefresh): Promise<boolean> => {
    if (nameChange?.previousRevision !== undefined) {
      const draft = editorDrafts.rules.get(nameChange.moduleId)
      if (draft?.definitionRevision === nameChange.previousRevision) draft.definitionRevision = nameChange.revision
    }
    const seq = ++metaSeqRef.current
    const result = await bridgeCall('meta')
    if (seq !== metaSeqRef.current || !result.ok) return false
    if (nameChange !== undefined) {
      publishMeta({ ...metaRef.current, modules: (result.value.meta as unknown as EngineMeta).modules }, false)
      return true
    }
    publishMeta({ ...metaRef.current, ...result.value.meta })
    paramEditor.refreshModules()
    for (const draft of editorDrafts.rules.values()) if (draft.loaded && draft.busy === undefined) draft.loaded = false
    publishDrafts()
    return true
  }, [editorDrafts, paramEditor, publishMeta, publishDrafts])
  const [moduleActions] = useState(() => createModuleActions({ enqueue: enqueueRuleTask, refresh: refreshModules }))
  const createModule = useCallback((): Promise<string | undefined> => {
    return moduleActions.create().then(result => {
      if (!result.ok) { showNotice('error', result.message ?? '新建模块失败'); return undefined }
      if (result.refreshError !== undefined) showNotice('error', '模块已创建，但列表刷新失败；请重新打开工作台，不要重复创建。')
      return result.value.id
    })
  }, [moduleActions, showNotice])
  const templateWriter = useRef<ReturnType<typeof createTemplateRuleWriter>>(undefined)
  templateWriter.current ??= createTemplateRuleWriter({
    drafts: editorDrafts, modules: () => metaRef.current.modules, changed: publishDrafts, markDeclared: markModuleDeclared,
    enqueue: enqueueRuleTask, actions: moduleActions,
    reconcileRules,
  })

  const currentSwitches = snapshotSwitches(fields)
  const dirtySwitches = !switchesEqual(currentSwitches, savedSwitches)



  const storeRef = useRef<GlobalWorkspaceStore>(undefined)
  storeRef.current = {
    editorDrafts,
    api,
    fields,
    getFields,
    subscribeFields,
    getDraftRevision,
    subscribeDrafts,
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
    patch,
    persistSwitches,
    persistParamOverrides: paramEditor.persistParamOverrides,
    moduleParamsOf: paramEditor.moduleParamsOf,
    ensureModuleParams: paramEditor.ensureModuleParams,
    setModuleParam: paramEditor.setModuleParam,
    get globalParams() { return paramEditor.globalParams },
    get globalParamsLoaded() { return paramEditor.globalParamsLoaded },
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
    createTemplateRule: templateWriter.current,
    dirtySwitches,
  }
  return storeRef.current
}
