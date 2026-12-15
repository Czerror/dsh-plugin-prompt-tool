import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { bridgeCall } from './bridge-client.ts'
import { createRuleEditor, getRulesDraft, type RuleEditor, type RulesDraft } from './rule-drafts.ts'
import type { DraftsPort, RuleEditingPort } from './store-ports.ts'
import type { PromptToolTranslate } from '../locales.ts'

export interface ModuleRuleEditor { moduleId: string; draft: RulesDraft; editor: RuleEditor }

type RuleEditorStore = DraftsPort & RuleEditingPort

export function useModuleRuleEditors(store: RuleEditorStore, moduleIds: readonly string[], t: PromptToolTranslate): ModuleRuleEditor[] {
  const identity = JSON.stringify([...new Set(moduleIds)].filter(Boolean))
  const ids = useMemo(() => JSON.parse(identity) as string[], [identity])
  const snapshot = useCallback(() => ids.reduce((revision, id) => revision + store.getDraftRevision(id), 0), [ids, store.getDraftRevision])
  useSyncExternalStore(store.subscribe, snapshot, snapshot)
  const active = useRef(moduleIds)
  active.current = moduleIds
  useEffect(() => { active.current = moduleIds; return () => { active.current = [] } }, [identity])
  const editors = useMemo(() => (JSON.parse(identity) as string[]).map(moduleId => {
    const draft = getRulesDraft(store.editorDrafts, moduleId)
    return { moduleId, draft, editor: createRuleEditor(moduleId, draft, {
      t, request: body => bridgeCall(t, 'rules', body, moduleId),
      onUnconfirmed: store.reconcileRules,
      enqueue: (_id, task) => store.enqueueRuleTask(task),
      isCurrent: () => active.current.includes(moduleId), changed: () => store.publishDrafts(moduleId),
    }) }
  }), [identity, store.editorDrafts, store.enqueueRuleTask, store.publishDrafts, store.reconcileRules, t])
  const pending = editors.filter(({ draft }) => !draft.loaded && !draft.retryCreate).map(({ moduleId }) => moduleId).join(',')
  useEffect(() => {
    for (const { editor, draft } of editors) if (!draft.loaded && !draft.retryCreate) void editor.load()
  }, [editors, pending])
  return editors
}
