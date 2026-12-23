import { useCallback, type ReactNode } from 'react'
import type { PromptToolTranslate } from '../../locales.ts'
import type { PromptToolStore } from '../../data/use-prompt-tool-store.ts'
import type { RuleDiagnosticsSession, RuleDiagnosticTarget } from '../../data/rule-diagnostics-session.ts'
import { WorkspaceDiagnostics } from './pages/WorkspaceDiagnostics.tsx'
import { AudiencePage } from './pages/AudiencePage.tsx'
import { WorkspaceFrame } from './WorkspaceFrame.tsx'
import type { ConfigPageBrowse } from './workspace-browse-state.ts'

interface PromptWorkspaceProps {
  store: PromptToolStore
  sessionId?: string
  browse: ConfigPageBrowse
  diagnostics: RuleDiagnosticsSession
  t: PromptToolTranslate
}

export function PromptWorkspace(props: PromptWorkspaceProps): ReactNode {
  const { store, browse, t, diagnostics, sessionId } = props
  const openDiagnosticTarget = useCallback((target: RuleDiagnosticTarget): void => {
    browse.diagnosticTarget = target
    browse.moduleFilter = target.moduleId
    browse.sidebar = 'rules'
    browse.diagnosticReturn = target
    browse.publish()
  }, [browse])
  const returnToDiagnostics = useCallback((): void => {
    browse.diagnosticTarget = undefined
    browse.sidebar = 'diagnostics'
    browse.publish()
  }, [browse])
  const finishDiagnosticReturn = useCallback(() => {
    if (!browse.diagnosticReturn) return
    browse.diagnosticReturn = undefined
    browse.publish()
  }, [browse])
  const renderDiagnostics = useCallback(() => <WorkspaceDiagnostics diagnostics={diagnostics} sessionId={sessionId} t={t}
    onLocate={openDiagnosticTarget} returnTarget={browse.diagnosticReturn} onReturnFocus={finishDiagnosticReturn} />,
  [diagnostics, sessionId, t, openDiagnosticTarget, browse, finishDiagnosticReturn])

  return (
    <WorkspaceFrame store={store} t={t}>
      <AudiencePage store={store} t={t} browse={browse} diagnostics={diagnostics} sessionId={sessionId}
        onReturnToDiagnostics={returnToDiagnostics} renderDiagnostics={renderDiagnostics} />
    </WorkspaceFrame>
  )
}
