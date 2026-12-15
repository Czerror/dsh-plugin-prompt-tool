import { useCallback, useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import type { createPromptToolStore, PromptToolStore } from '../../data/use-prompt-tool-store.ts'
import type { PromptToolHostApi } from '../../data/host-api.ts'
import type { RuleDiagnosticsSession } from '../../data/rule-diagnostics-session.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { PromptWorkspace } from '../workspace/PromptWorkspace.tsx'
import type { ConfigPageBrowse } from '../workspace/workspace-browse-state.ts'
import type { NativeWorkbenchRenderProps } from './register-workbench.tsx'

export interface NativeWorkspaceOwner {
  browse: ConfigPageBrowse
  store: ReturnType<typeof createPromptToolStore>
  diagnostics: RuleDiagnosticsSession
  sessionApi(sessionId?: string): PromptToolHostApi
  t: PromptToolTranslate
  mainSession(): string | undefined
  subscribeMainSession(listener: () => void): () => void
}

export function NativeWorkspace(props: NativeWorkbenchRenderProps & { owner: NativeWorkspaceOwner }): ReactNode {
  return props.visible ? <VisibleWorkspace owner={props.owner} sessionId={props.sessionId} /> : null
}

function VisibleWorkspace({ owner, sessionId: explicitSession }: { owner: NativeWorkspaceOwner; sessionId?: string }): ReactNode {
  const selectedSession = useSyncExternalStore(owner.subscribeMainSession, owner.mainSession, owner.mainSession)
  const sessionId = explicitSession || selectedSession
  const global = useSyncExternalStore(owner.store.subscribe, owner.store.getSnapshot, owner.store.getSnapshot)
  const api = useMemo(() => owner.sessionApi(sessionId), [owner, sessionId])
  const context = global.instructionsFor(sessionId)
  const revision = useSyncExternalStore(global.subscribe, context.snapshot, context.snapshot)
  const editor = context.editor
  const cards = useMemo(() => editor.projectCards(), [editor, revision])
  const fields = useMemo(() => ({ ...global.fields, instructionCards: cards }), [global.fields, cards])
  const { openWorkspace, releaseInstructions, load } = global
  const reload = useCallback((options?: { silent?: boolean }) => load({ ...options, sessionId }), [load, sessionId])
  useEffect(() => {
    void openWorkspace(sessionId)
    return () => releaseInstructions(sessionId)
  }, [openWorkspace, releaseInstructions, sessionId])
  const store = useMemo<PromptToolStore>(() => ({
    ...global, api, fields, load: reload, getFields: () => fields,
    getInstructionPool: editor.getPool, patchInstructionText: editor.patchText,
    persistInstructionFiles: editor.saveFiles, reloadInstructionFile: editor.reloadFile,
    instructionPolicy: editor.getPolicy(), updateInstructionPolicy: editor.updatePolicy,
  }), [global, api, fields, reload, editor])
  return <PromptWorkspace
    store={store} sessionId={sessionId} browse={owner.browse}
    diagnostics={owner.diagnostics} t={owner.t}
  />
}
