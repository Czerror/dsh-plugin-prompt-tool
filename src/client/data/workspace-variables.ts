import type { PromptToolTranslate } from '../locales.ts'
import type { ModuleVariableScope } from '../../shared/module-variables.ts'
import { readPublication } from '../../shared/publication.ts'
import { bridgeCall, errorMessage } from './bridge-client.ts'
import { isVersionConflict, type Publication } from './resource-track.ts'
import type { DraftsPort, VariablesPort } from './store-ports.ts'
import type { SerialTaskQueue } from './save-queue.ts'
import type { WorkspaceDrafts } from './workspace-drafts.ts'
import { VARIABLE_SECTIONS } from './layer-cards.ts'
import {
  createVariablesDraft, emptyModuleVariables, readVariablesDraft, retryModuleVariablesPublication as retryPublication,
  saveVariableRows, variableValues, variablesChanged, variablesDirty, type VariablesDraft, type ModuleVariablesView,
} from './module-variables.ts'

interface VariableEditorDependencies {
  t: PromptToolTranslate
  editorDrafts: WorkspaceDrafts
  mountEditor: DraftsPort['mountEditor']
  publishDrafts: DraftsPort['publishDrafts']
  openEditors: ReadonlyMap<object, ReadonlySet<() => void>>
  editableSubject: (moduleId: string) => boolean
  sectionDeclared: (moduleId: string, ...sections: string[]) => boolean
  enqueue: SerialTaskQueue['enqueue']
  invalidate: () => void
  edited: () => void
  showPublication: (publication: Publication, success: string) => void
  showNotice: (kind: 'ok' | 'error', message: string, variables?: VariablesDraft) => void
  wasFailed: (draft: VariablesDraft) => boolean
}

export function createWorkspaceVariables(deps: VariableEditorDependencies) {
  const { t, editorDrafts, mountEditor, publishDrafts, openEditors, editableSubject, sectionDeclared, enqueue,
    invalidate, edited, showPublication, showNotice, wasFailed } = deps
  const variablesScopes = new Map<string, ModuleVariableScope>()
  const scopeOf = (moduleId: string) => variablesScopes.get(moduleId) ?? 'module'
  const variablesDraftFor = (moduleId: string, scope: ModuleVariableScope): VariablesDraft => {
    const key = `${moduleId}:${scope}`
    const retained = editorDrafts.variables.get(key)
    if (retained !== undefined) return retained
    const created = createVariablesDraft(scope)
    editorDrafts.variables.set(key, created)
    return created
  }

  const setModuleVariables: VariablesPort['setModuleVariables'] = (moduleId, next) => {
    const draft = variablesDraftFor(moduleId, scopeOf(moduleId))
    draft.rows = next
    edited()
  }
  const setModuleVariableSettings: VariablesPort['setModuleVariableSettings'] = (moduleId, next) => {
    if (scopeOf(moduleId) !== 'module') return
    const draft = variablesDraftFor(moduleId, 'module')
    Object.assign(draft, next)
    edited()
  }

  const outdated = new WeakSet<VariablesDraft>()
  const refreshVariables = async (moduleId: string, scope: ModuleVariableScope, mode?: 'verify' | 'discard'): Promise<void> => {
    const draft = variablesDraftFor(moduleId, scope)
    const discard = mode === 'discard'
    if (draft.conflict !== discard) return
    if (!mode && scope === 'module' && !sectionDeclared(moduleId, ...VARIABLE_SECTIONS)) {
      draft.baseline ??= emptyModuleVariables()
      invalidate()
      return
    }
    outdated.delete(draft)
    const pending = readVariablesDraft(moduleId, draft, body => bridgeCall(t, 'moduleVariables', body), t, discard)
    invalidate()
    await pending
    invalidate()
    if (scopeOf(moduleId) === scope && draft.error) showNotice('error', draft.error, draft)
    else if (discard && !draft.conflict && wasFailed(draft)) showNotice('ok', '')
  }
  const reloadModuleVariables = async (moduleId: string): Promise<void> => {
    const draft = editorDrafts.variables.get(`${moduleId}:module`)
    if (!draft || draft.baseline?.publicationPending || variablesDirty(draft)) return
    Object.assign(draft, createVariablesDraft('module'), { latest: draft.latest, baseline: undefined, inherited: undefined })
    await refreshVariables(moduleId, 'module', 'verify')
  }
  const openModuleVariables: VariablesPort['openModuleVariables'] = (moduleId, scope) => {
    const draft = variablesDraftFor(moduleId, scope)
    if ((!draft.baseline || outdated.has(draft)) && !draft.loading && !draft.saving) void refreshVariables(moduleId, scope)
    return mountEditor(draft, () => {
      if (!draft.loading && !draft.saving && (outdated.has(draft) || !draft.baseline?.publicationPending && !variablesDirty(draft))) void refreshVariables(moduleId, scope)
    })
  }
  const setModuleVariablesScope = (moduleId: string, scope: ModuleVariableScope): void => {
    if (scopeOf(moduleId) === scope) return
    variablesScopes.set(moduleId, scope)
    invalidate()
    if (!variablesDraftFor(moduleId, scope).saving) void refreshVariables(moduleId, scope)
  }

  function invalidateGlobalPeers(saved: VariablesDraft) {
    for (const draft of editorDrafts.variables.values()) {
      if (draft === saved || draft.scope === 'global' && variablesDirty(draft)) continue
      if (draft.scope === 'module' && !draft.loading) {
        if (saved.baseline) draft.inherited = saved.baseline.variables
        continue
      }
      if (draft.loading) { draft.latest++; draft.loading = false }
      outdated.add(draft)
      openEditors.get(draft)?.values().next().value?.()
    }
  }

  const saveModuleVariables: VariablesPort['saveModuleVariables'] = async (moduleId, action) => {
    if (!editableSubject(moduleId)) {
      showNotice('error', t('store.noSubject'))
      return false
    }
    const scope = scopeOf(moduleId)
    const draft = variablesDraftFor(moduleId, scope)
    if (draft.baseline === undefined) {
      showNotice('error', t('store.modulePending'))
      return false
    }
    const { rows, enabled, variableGroup, latest } = draft
    draft.saving += 1
    invalidate()
    return enqueue(async () => {
      try {
        if (latest !== draft.latest || draft.conflict) return false
        const baseline = draft.baseline
        await saveVariableRows(moduleId, draft, action === 'clear' ? [] : rows, enabled,
          body => bridgeCall(t, 'moduleVariables', body), t, editorDrafts.rules.get(moduleId), variableGroup)
        if (scope === 'global' && baseline?.revisions.global !== draft.baseline?.revisions.global) invalidateGlobalPeers(draft)
        if (action === 'clear' && draft.rows === rows) draft.rows = []
        if (draft.baseline && draft.baseline !== baseline && (draft.baseline.publicationPending || openEditors.has(draft) || wasFailed(draft))) {
          showPublication(readPublication(draft.baseline), t('store.variablesSaved'))
        }
        return action === 'clear' || !draft.baseline?.publicationPending
      } catch (error) {
        draft.conflict = isVersionConflict(error)
        draft.error = errorMessage(error)
        if (scopeOf(moduleId) === scope) showNotice('error', draft.error, draft)
        return false
      } finally { draft.saving -= 1; invalidate(); publishDrafts() }
    })
  }

  const retryModuleVariablesPublication = async (moduleId: string): Promise<boolean> => {
    if (!editableSubject(moduleId)) {
      showNotice('error', t('store.noSubject'))
      return false
    }
    const scope = scopeOf(moduleId)
    const draft = variablesDraftFor(moduleId, scope)
    return enqueue(async () => {
      if (!draft.baseline?.publicationPending) {
        await refreshVariables(moduleId, scope)
        return !draft.error
      }
      const result = await retryPublication(moduleId, draft.baseline, body => bridgeCall(t, 'moduleVariables', body), t)
      draft.baseline = result.baseline
      draft.error = result.publicationError ?? ''
      invalidate()
      if (result.baseline.publicationPending || openEditors.has(draft)) showPublication(readPublication(result.baseline), t('publication.done'))
      return !result.baseline.publicationPending
    }).catch(error => { showNotice('error', errorMessage(error)); return false })
  }

  const moduleVariables = (moduleId: string): ModuleVariablesView => {
    const scope = scopeOf(moduleId)
    const draft = variablesDraftFor(moduleId, scope)
    const { variables, issues, valid } = variableValues(draft)
    return {
      scope,
      rows: draft.rows,
      savedRows: draft.savedRows,
      issues,
      values: variables,
      saving: draft.saving > 0,
      conflict: draft.conflict,
      changed: variablesChanged(draft, valid),
      inherited: draft.inherited ?? {},
      enabled: draft.enabled,
      variableGroup: draft.variableGroup,
      loading: draft.loading || draft.baseline === undefined,
      error: draft.error,
      publicationPending: draft.baseline?.publicationPending === true,
    }
  }

  return {
    port: {
      moduleVariables, openModuleVariables, setModuleVariablesScope, setModuleVariables, setModuleVariableSettings,
      discardModuleVariables: (moduleId: string, scope: ModuleVariableScope) => refreshVariables(moduleId, scope, 'discard'),
      saveModuleVariables, retryModuleVariablesPublication, reloadModuleVariables,
    },
    forgetModule(moduleId: string) {
      variablesScopes.delete(moduleId)
      const key = `${moduleId}:module`
      const draft = editorDrafts.variables.get(key)
      if (draft) draft.latest++
      editorDrafts.variables.delete(key)
    },
    reconcile(isPresent: (moduleId: string) => boolean) {
      let error: string | undefined
      for (const [id, scope] of variablesScopes) {
        if (!isPresent(id)) { variablesScopes.delete(id); continue }
        const draft = variablesDraftFor(id, scope)
        error ||= draft.error || draft.baseline?.publicationError
      }
      return error
    },
  }
}
