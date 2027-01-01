import { useCallback, useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import type { createPromptToolStore, PromptToolStore } from '../../data/use-prompt-tool-store.ts'
import type { HostApiPort } from '../../data/store-ports.ts'
import type { RuleDiagnosticsSession } from '../../data/rule-diagnostics-session.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { PromptWorkspace } from '../workspace/PromptWorkspace.tsx'
import type { ConfigPageBrowse } from '../workspace/workspace-browse-state.ts'
import type { NativeWorkbenchRenderProps } from './register-workbench.tsx'

export interface NativeWorkspaceOwner {
  browse: ConfigPageBrowse
  store: ReturnType<typeof createPromptToolStore>
  diagnostics: RuleDiagnosticsSession
  watchModelDirectory: HostApiPort['watchModelDirectory']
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
  const context = global.instructionsFor(sessionId)
  const revision = useSyncExternalStore(global.subscribe, context.snapshot, context.snapshot)
  const editor = context.editor
  const instructionCards = useMemo(() => editor.projectCards(), [editor, revision])
  const { openWorkspace, releaseInstructions, load } = global
  const reload = useCallback((options?: { silent?: boolean }) => load({ ...options, sessionId }), [load, sessionId])
  useEffect(() => {
    void openWorkspace(sessionId)
    return () => releaseInstructions(sessionId)
  }, [openWorkspace, releaseInstructions, sessionId])
  const store = useMemo<PromptToolStore>(() => ({
    ...global, sessionId, watchModelDirectory: owner.watchModelDirectory, instructionCards, load: reload,
    getInstructionPool: editor.getPool, patchInstructionText: editor.patchText,
    persistInstructionFiles: editor.saveFiles, reloadInstructionFile: editor.reloadFile,
    instructionPolicy: editor.getPolicy(), updateInstructionPolicy: editor.updatePolicy,
  }), [global, owner, sessionId, instructionCards, reload, editor])
  return <PromptWorkspace
    store={store} sessionId={sessionId} browse={owner.browse}
    diagnostics={owner.diagnostics} t={owner.t}
  />
}
