import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from 'react'
import type { createPromptToolStore, GlobalWorkspaceStore, PromptToolStore } from '../../data/use-prompt-tool-store.ts'
import type { PromptToolHostApi } from '../../data/host-api.ts'
import type { RuleDiagnosticsSession } from '../../data/rule-diagnostics-session.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { PromptWorkspace } from '../workspace/PromptWorkspace.tsx'
import type { NativeWorkspaceState } from './native-workspace-state.ts'
import type { NativeWorkbenchRenderProps } from './register-workbench.tsx'

export interface NativeWorkspaceOwner {
  state: NativeWorkspaceState
  store: ReturnType<typeof createPromptToolStore>
  diagnostics: RuleDiagnosticsSession
  sessionApi(sessionId?: string): PromptToolHostApi
  t: PromptToolTranslate
  mainSession(): string | undefined
  subscribeMainSession(listener: () => void): () => void
}

const documentVisible = (): boolean => typeof document === 'undefined' || document.visibilityState === 'visible'
const subscribeVisibility = (listener: () => void): (() => void) => {
  document.addEventListener('visibilitychange', listener)
  return () => document.removeEventListener('visibilitychange', listener)
}

export function NativeWorkspace(props: NativeWorkbenchRenderProps & { owner: NativeWorkspaceOwner }): ReactNode {
  const { owner } = props
  const selectedSession = useSyncExternalStore(owner.subscribeMainSession, owner.mainSession, owner.mainSession)
  const sessionId = props.sessionId ?? (props.placement === 'main' ? selectedSession : undefined)
  const id = useRef(Symbol('workspace')).current
  const foreground = useSyncExternalStore(subscribeVisibility, documentVisible, () => true)
  const visible = props.visible === true && foreground
  const store = useSyncExternalStore(owner.store.subscribe, owner.store.getSnapshot, owner.store.getSnapshot)
  const activity = useSyncExternalStore(owner.state.subscribe, owner.state.getSnapshot, owner.state.getSnapshot)
  useEffect(() => {
    if (visible) return owner.state.mount(id)
  }, [owner.state, id, visible])
  if (!visible || !activity.active) return null
  return <VisibleWorkspace owner={owner} global={store} sessionId={sessionId} />
}

function VisibleWorkspace({ owner, global, sessionId }: { owner: NativeWorkspaceOwner; global: GlobalWorkspaceStore; sessionId?: string }): ReactNode {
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
  const store: PromptToolStore = {
    ...global, api, fields, load: reload, getFields: () => fields,
    getInstructionPool: editor.getPool, patchInstructionText: editor.patchText,
    persistInstructionFiles: editor.saveFiles, reloadInstructionFile: editor.reloadFile,
    instructionPolicy: editor.getPolicy(), updateInstructionPolicy: editor.updatePolicy,
  }
  return <PromptWorkspace
    store={store} sessionId={sessionId} browse={owner.state.browse}
    diagnostics={owner.diagnostics} t={owner.t}
  />
}
