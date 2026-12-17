import { useSyncExternalStore, type ReactNode } from 'react'
import type { RuleDiagnosticsSession, RuleDiagnosticTarget } from '../../../data/rule-diagnostics-session.ts'
import type { PromptToolTranslate } from '../../../locales.ts'
import { ContextActivationDiagnosticsCard } from '../../../features/prompts/ContextActivationDiagnosticsCard.tsx'
import { PreStepPanel } from '../../../features/prompts/PreStepPanel.tsx'
import { DiagnosticsPanel } from '../../../features/modules/DiagnosticsPanel.tsx'
import { StatusDot } from '../../../ui/StatusDot.tsx'
import { Button } from '../../../ui/Button.tsx'
import { IconPlayOutlineRegular, IconRefreshOutlineRegular } from '../../../ui/icons.tsx'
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
  const empty = snapshot.status === 'ready' && !message && !snapshot.records.length
    && !context?.records.length && !context?.preStep?.records.length
  const showRules = time !== undefined || snapshot.status === 'error'
  const ruleTime = time?.toLocaleString()
  const contextTime = context?.diagnosedAt === undefined ? undefined : new Date(context.diagnosedAt).toLocaleString()
  const lastRun = ruleTime && t('diagnostics.ready', { time: ruleTime })
  return <section className={css.card} aria-label={t('diagnostics.title')}>
      <header className={css.header}>
        <h2>{t('rules.sidebarDiagnostics')}</h2>
        <span className={css.stamp} role="status" aria-atomic="true" data-action-hint={lastRun}>
          <StatusDot tone={message ? 'warning' : time && !snapshot.busy ? 'success' : 'neutral'} />
          {snapshot.busy ? t('diagnostics.running') : time ? <time aria-label={lastRun} dateTime={time.toISOString()}>{time.toLocaleTimeString(undefined, { hourCycle: 'h23' })}</time>
            : !message && t('diagnostics.never')}
        </span>
        <Button className={css.run} icon data-action-hint="" aria-label={t(snapshot.busy ? 'diagnostics.running' : 'diagnostics.run')}
          aria-busy={snapshot.busy} disabled={snapshot.busy} onClick={() => { void props.diagnostics.run(sessionId) }}>
          {time || message ? <IconRefreshOutlineRegular /> : <IconPlayOutlineRegular />}
        </Button>
      </header>
      {message && <p className={css.notice} role="status">{message}</p>}
      {empty && <p className={css.empty} role="status">{t('diagnostics.noRuleRecords')}</p>}
      {(showRules || context) && <div className={css.groups}>
        {context?.preStep && <PreStepPanel key={`batch:${sessionId}`} batch={context.preStep} sessionId={context.sessionId}
          t={t} onLocate={props.onLocate} returnTarget={restoreBatch ? props.returnTarget : undefined} onReturnFocus={props.onReturnFocus} />}
        {showRules && <DiagnosticsPanel snapshot={snapshot} t={t} onLocate={props.onLocate}
          returnTarget={props.returnTarget?.preStep ? undefined : props.returnTarget} onReturnFocus={props.onReturnFocus} />}
        <ContextActivationDiagnosticsCard key={sessionId} snapshot={context} sessionId={sessionId}
          lastRun={contextTime !== ruleTime ? contextTime : undefined} t={t} />
      </div>}
    </section>
}
