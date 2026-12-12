import { useSyncExternalStore, type ReactNode } from 'react'
import type { RuleDiagnosticsSession, RuleDiagnosticTarget } from '../../../data/rule-diagnostics-session.ts'
import type { PromptToolTranslate } from '../../../locales.ts'
import { ContextActivationDiagnosticsCard } from '../../../features/prompts/ContextActivationDiagnosticsCard.tsx'
import { PreStepPanel } from '../../../features/prompts/PreStepPanel.tsx'
import { DiagnosticsPanel } from '../../../features/modules/DiagnosticsPanel.tsx'
import { StatusDot } from '../../../ui/StatusDot.tsx'
import { Button } from '../../../ui/Button.tsx'
import css from './diagnostics.module.css'

export function WorkspaceDiagnostics(props: {
  sessionId?: string
  diagnostics: RuleDiagnosticsSession
  t: PromptToolTranslate
  onLocate?: (target: RuleDiagnosticTarget) => void
  returnTarget?: RuleDiagnosticTarget
  onReturnFocus?: () => void
}): ReactNode {
  const snapshot = useSyncExternalStore(props.diagnostics.subscribe, props.diagnostics.getSnapshot, props.diagnostics.getSnapshot)
  const { sessionId, t } = props
  const context = snapshot.context?.sessionId === sessionId ? snapshot.context : undefined
  const restoreBatch = context && props.returnTarget?.preStep?.sessionId === context.sessionId
  const message = snapshot.status === 'stale' ? t('diagnostics.stale')
    : snapshot.status === 'error' ? t(context?.error !== undefined ? 'diagnostics.failed' : 'diagnostics.rulesFailed')
      : context?.error !== undefined ? t('diagnostics.contextFailed')
        : sessionId !== undefined && snapshot.diagnosedAt !== undefined && !context ? t('diagnostics.contextPending') : undefined
  const time = snapshot.diagnosedAt === undefined ? undefined : new Date(snapshot.diagnosedAt)
  const lastRun = time && t('diagnostics.ready', { time: time.toLocaleString() })
  return <section className={css.card} aria-label={t('diagnostics.title')}>
      <header className={css.header}>
        <h2>{t('rules.sidebarDiagnostics')}</h2>
        <span className={css.stamp} role="status" aria-atomic="true" data-action-hint={lastRun}>
          <StatusDot tone={message ? 'warning' : time && !snapshot.busy ? 'success' : 'neutral'} />
          {time ? <time aria-label={lastRun} dateTime={time.toISOString()}>{time.toLocaleTimeString(undefined, { hourCycle: 'h23' })}</time>
            : snapshot.busy ? t('diagnostics.running') : t('diagnostics.never')}
        </span>
        <Button className={css.run} variant="ghost" aria-label={t(snapshot.busy ? 'diagnostics.running' : 'diagnostics.run')}
          aria-busy={snapshot.busy} disabled={snapshot.busy} onClick={() => { void props.diagnostics.run(sessionId) }}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M13.4 7A5.5 5.5 0 1 0 13 10.4M13.4 3.3V7H9.7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span>{t(snapshot.busy ? 'diagnostics.running' : 'diagnostics.run')}</span>
        </Button>
      </header>
      {message && <p className={css.notice} role="status">{message}</p>}
      <div className={css.groups}>
        {context?.preStep && <PreStepPanel key={`batch:${sessionId}`} batch={context.preStep} sessionId={context.sessionId}
          t={t} onLocate={props.onLocate} returnTarget={restoreBatch ? props.returnTarget : undefined} onReturnFocus={props.onReturnFocus} />}
        <DiagnosticsPanel snapshot={snapshot} t={t} onLocate={props.onLocate}
          returnTarget={props.returnTarget?.preStep ? undefined : props.returnTarget} onReturnFocus={props.onReturnFocus} />
        <ContextActivationDiagnosticsCard key={sessionId} snapshot={context} sessionId={sessionId} t={t} />
      </div>
    </section>
}
