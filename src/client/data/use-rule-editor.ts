import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { bridgeCall, type BridgeResult } from './bridge-client.ts'
import type { RulesSnapshot } from '../../shared/rules.ts'
import { createRuleEditor, getRulesDraft, type RuleEditor, type RulesDraft } from './rule-drafts.ts'
import type { DraftsPort, RuleEditingPort } from './store-ports.ts'

export interface ModuleRuleEditor { moduleId: string; draft: RulesDraft; editor: RuleEditor }

export type RuleEditorStore = DraftsPort & RuleEditingPort

export function useModuleRuleEditors(store: RuleEditorStore, moduleIds: readonly string[]): ModuleRuleEditor[] {
  const identity = JSON.stringify([...new Set(moduleIds)].filter(Boolean))
  const ids = useMemo(() => JSON.parse(identity) as string[], [identity])
  const subscribe = useCallback((listener: () => void) => {
    const disposers = ids.map(id => store.subscribeDrafts(() => listener(), id))
    return () => { for (const dispose of disposers) dispose() }
  }, [ids, store.subscribeDrafts])
  const snapshot = useCallback(() => ids.reduce((revision, id) => revision + store.getDraftRevision(id), 0), [ids, store.getDraftRevision])
  useSyncExternalStore(subscribe, snapshot, snapshot)
  const active = useRef(moduleIds)
  active.current = moduleIds
  useEffect(() => { active.current = moduleIds; return () => { active.current = [] } }, [identity])
  const editors = useMemo(() => (JSON.parse(identity) as string[]).map(moduleId => {
    const draft = getRulesDraft(store.editorDrafts, moduleId)
    return { moduleId, draft, editor: createRuleEditor(moduleId, draft, {
      request: body => bridgeCall('rules', body, moduleId) as Promise<BridgeResult<RulesSnapshot>>,
      onUnconfirmed: store.reconcileRules,
      enqueue: (_id, task) => store.enqueueRuleTask(task),
      isCurrent: () => active.current.includes(moduleId), changed: () => store.publishDrafts(moduleId),
    }) }
  }), [identity, store.editorDrafts, store.enqueueRuleTask, store.publishDrafts, store.reconcileRules])
  const pending = editors.filter(({ draft }) => !draft.loaded && !draft.retryCreate).map(({ moduleId }) => moduleId).join(',')
  useEffect(() => {
    for (const { editor, draft } of editors) if (!draft.loaded && !draft.retryCreate) void editor.load()
  }, [editors, pending])
  return editors
}
