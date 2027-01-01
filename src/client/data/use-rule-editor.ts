import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { bridgeCall } from './bridge-client.ts'
import { createRuleEditor, getRulesDraft, type RuleEditor, type RulesDraft } from './rule-drafts.ts'
import type { DraftsPort, RuleEditingPort } from './store-ports.ts'
import type { PromptToolTranslate } from '../locales.ts'

export interface ModuleRuleEditor { moduleId: string; draft: RulesDraft; editor: RuleEditor }

type RuleEditorStore = DraftsPort & RuleEditingPort

export function moduleRuleEditor(store: RuleEditorStore, t: PromptToolTranslate, moduleId: string, draft: RulesDraft,
  isCurrent: () => boolean, changed: () => void): ModuleRuleEditor {
  return { moduleId, draft, editor: createRuleEditor(moduleId, draft, {
    t, request: body => bridgeCall(t, 'rules', body), onUnconfirmed: store.reconcileRules,
    enqueue: (_id, task) => store.enqueueRuleTask(task),
    isCurrent, changed,
  }) }
}

export function useModuleRuleEditors(store: RuleEditorStore, moduleIds: readonly string[], t: PromptToolTranslate) {
  const identity = JSON.stringify([...new Set(moduleIds)].filter(Boolean))
  const ids = useMemo(() => JSON.parse(identity) as string[], [identity])
  const snapshot = useCallback(() => ids.reduce((revision, id) => revision + store.getDraftRevision(id), 0), [ids, store.getDraftRevision])
  const revision = useSyncExternalStore(store.subscribe, snapshot, snapshot)
  const active = useRef(moduleIds)
  active.current = moduleIds
  useEffect(() => { active.current = moduleIds; return () => { active.current = [] } }, [identity])
  const editors = useMemo(() => ids.map(moduleId =>
    moduleRuleEditor(store, t, moduleId, getRulesDraft(store.editorDrafts, moduleId),
      () => active.current.includes(moduleId), () => store.publishDrafts(moduleId))),
  [ids, store.editorDrafts, store.enqueueRuleTask, store.publishDrafts, store.reconcileRules, t])
  useEffect(() => {
    for (const { editor, draft } of editors) {
      if (!draft.loaded && !draft.busy && !draft.retryCreate && draft.retry !== 'read') void editor.load()
    }
  }, [editors, revision])
  return { editors, revision }
}
