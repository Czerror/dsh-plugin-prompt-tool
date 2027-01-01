import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { PromptToolTranslate } from '../../locales.ts'
import type { RuleDiagnosticsSnapshot, RuleDiagnosticTarget } from '../../data/rule-diagnostics-session.ts'
import type { RuleDiagnosticRecord } from '../../../shared/bridge-contract.ts'
import { DiagnosticGroup } from '../../ui/DiagnosticGroup.tsx'
import { Button } from '../../ui/Button.tsx'
import { IconLocateOutlineRegular } from '../../ui/icons.tsx'
import css from '../../ui/diagnostics.module.css'

const recordKey = ({ moduleId, ruleId, channel, actionId, agentId }: Pick<RuleDiagnosticRecord, 'moduleId' | 'ruleId' | 'channel' | 'actionId' | 'agentId'>): string =>
  JSON.stringify([moduleId, ruleId, channel, actionId, agentId])

export function DiagnosticsPanel(props: {
  snapshot: RuleDiagnosticsSnapshot
  t: PromptToolTranslate
  onLocate?: (target: RuleDiagnosticTarget) => void
  returnTarget?: RuleDiagnosticTarget
  onReturnFocus?: () => void
}): ReactNode {
  const { t, snapshot, onLocate, returnTarget, onReturnFocus } = props
  const sectionButton = useRef<HTMLButtonElement>(null)
  const returnButton = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [openModules, setOpenModules] = useState(() => new Set<string | undefined>())
  const [openRecords, setOpenRecords] = useState(() => new Set<string>())
  const [previousRecords, setPreviousRecords] = useState(snapshot.records)
  if (previousRecords !== snapshot.records) {
    setPreviousRecords(snapshot.records)
    if (openModules.size) setOpenModules(new Set())
    if (openRecords.size) setOpenRecords(new Set())
  }
  const returnKey = returnTarget === undefined ? undefined : recordKey(returnTarget)
  const expanded = open || returnKey !== undefined
  const groups = useMemo(() => {
    const grouped = new Map<string | undefined, RuleDiagnosticRecord[]>()
    if (expanded) for (const record of snapshot.records) {
      const records = grouped.get(record.moduleId)
      if (records) records.push(record)
      else grouped.set(record.moduleId, [record])
    }
    return grouped
  }, [expanded, snapshot.records])

  useLayoutEffect(() => {
    if (returnTarget === undefined || returnKey === undefined) return
    if (returnButton.current) {
      setOpen(true)
      setOpenModules(current => new Set(current).add(returnTarget.moduleId))
      setOpenRecords(current => new Set(current).add(returnKey))
    }
    const frame = requestAnimationFrame(() => {
      const target = returnButton.current ?? sectionButton.current
      target?.focus()
      onReturnFocus?.()
    })
    return () => cancelAnimationFrame(frame)
  }, [returnTarget, returnKey, onReturnFocus, snapshot.records])

  const count = snapshot.diagnosedAt === undefined ? undefined : snapshot.records.length
  const summary = count !== undefined && snapshot.status === 'error' ? t('diagnostics.previousCount', { count }) : count
  return <DiagnosticGroup label={t('diagnostics.rules')} meta={summary} open={expanded}
    onToggle={() => setOpen(!expanded)} triggerRef={sectionButton}>
    {() => <>
      {snapshot.status === 'error' && snapshot.error && <p className={css.notice} role="status">{t('diagnostics.error', { error: snapshot.error })}</p>}
      {snapshot.diagnosedAt !== undefined && <>
        <p className={css.facts}>
          <span>{snapshot.configs === undefined ? t('diagnostics.configsUnavailable') : t('diagnostics.configs', snapshot.configs)}</span>
          <span>{t('diagnostics.unavailable', { count: snapshot.unavailableCount })}</span>
        </p>
        {snapshot.dropped > 0 && <p className={css.notice}>{t('diagnostics.dropped', { count: snapshot.dropped })}</p>}
      </>}
      {[...groups].map(([moduleId, records]) => <DiagnosticGroup key={JSON.stringify([moduleId])}
        label={moduleId ?? t('diagnostics.unknownModule')} meta={records.length} level="group"
        open={openModules.has(moduleId) || (returnTarget !== undefined && returnTarget.moduleId === moduleId)}
        onToggle={() => setOpenModules(current => {
          const next = new Set(current)
          if (next.has(moduleId)) next.delete(moduleId)
          else next.add(moduleId)
          return next
        })}>
        {() => records.map(record => {
          const key = recordKey(record)
          const isOpen = openRecords.has(key) || key === returnKey
          return <DiagnosticGroup key={key} label={record.actionId ? `${record.ruleId} / ${record.actionId}` : record.ruleId}
            meta={isOpen ? undefined : record.channel} level="record" open={isOpen}
            onToggle={() => setOpenRecords(current => {
              const next = new Set(current)
              if (next.has(key)) next.delete(key)
              else next.add(key)
              return next
            })}>
            {() => {
              const { ruleId, channel, actionId, agentId, identityOutcome, hit, miss, unavailable, error } = record
              const identity = [moduleId, ruleId, actionId, channel, agentId].filter(Boolean).join(' / ')
              return <>
                <p className={css.recordHeading}>
                  <span>{[channel, agentId].filter(Boolean).join(' · ')}</span>
                  {moduleId !== undefined && onLocate && <Button icon ref={key === returnKey ? returnButton : undefined}
                    data-action-hint={t('diagnostics.locate')} aria-label={`${t('diagnostics.locate')} ${identity}`}
                    onClick={() => onLocate({ moduleId, ruleId, channel, actionId, agentId })}>
                    <IconLocateOutlineRegular />
                  </Button>}
                </p>
                {identityOutcome === undefined ? <p className={css.recordCounts}>
                  <span>{t('diagnostics.hits', { count: hit })}</span>
                  <span>{t('diagnostics.misses', { count: miss })}</span>
                  <span>{t('diagnostics.unavailable', { count: unavailable })}</span>
                  <span>{t('diagnostics.errors', { count: error })}</span>
                </p> : <p className={css.facts}>{t(`diagnostics.latest.${identityOutcome}`)}</p>}
                {record.reason !== undefined && <p className={css.reason}>{record.reason}</p>}
              </>
            }}
          </DiagnosticGroup>
        })}
      </DiagnosticGroup>)}
    </>}
  </DiagnosticGroup>
}
