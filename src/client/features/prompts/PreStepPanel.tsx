import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { PreStepDiagnostics } from '../../../engine/compile/diagnostics.ts'
import type { PreStepView, RuleDiagnosticTarget } from '../../data/rule-diagnostics-session.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { Button } from '../../ui/Button.tsx'
import { IconLocateOutlineRegular } from '../../ui/icons.tsx'
import { DiagnosticGroup } from '../../ui/DiagnosticGroup.tsx'
import { SearchInput } from '../../ui/SearchInput.tsx'
import controls from '../../ui/controls.module.css'
import css from '../../ui/diagnostics.module.css'

const views = ['all', 'included', 'excluded'] as const
const recordKey = ({ moduleId, ruleId, actionId }: Pick<RuleDiagnosticTarget, 'moduleId' | 'ruleId' | 'actionId'>) =>
  JSON.stringify([moduleId, ruleId, actionId])

export function PreStepPanel(props: {
  sessionId: string
  batch: PreStepDiagnostics
  t: PromptToolTranslate
  onLocate?: (target: RuleDiagnosticTarget) => void
  returnTarget?: RuleDiagnosticTarget
  onReturnFocus?: () => void
}): ReactNode {
  const { sessionId, batch, t, onLocate, returnTarget, onReturnFocus } = props
  const [query, setQuery] = useState(returnTarget?.preStep?.query ?? '')
  const [view, setView] = useState<PreStepView>(returnTarget?.preStep?.view ?? 'all')
  const [open, setOpen] = useState(returnTarget !== undefined)
  const [selected, select] = useState(returnTarget && recordKey(returnTarget))
  const section = useRef<HTMLButtonElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (!returnTarget) return
    const frame = requestAnimationFrame(() => {
      const target = button.current ?? section.current
      target?.focus()
      onReturnFocus?.()
    })
    return () => cancelAnimationFrame(frame)
  }, [returnTarget, onReturnFocus])
  const count = batch.records.length
  const step = batch.turn !== undefined && batch.step !== undefined
    ? t('diagnostics.batchStep', { turn: batch.turn, step: batch.step }) : undefined
  return <div className={css.batch}>
    <DiagnosticGroup label={t('diagnostics.batch')} open={open} onToggle={() => setOpen(!open)} triggerRef={section}
      hint={step} meta={<><strong>{t('diagnostics.actionCount', { count: batch.truncated ? `${count}+` : count })}</strong>
        {step && <span>T{batch.turn} S{batch.step}</span>}</>}>
      {() => {
        if (!count) return <p className={css.notice}>{t('diagnostics.batchEmpty')}</p>
        const needle = query.trim().toLowerCase()
        const matches = needle ? batch.records.filter(row =>
          [row.moduleId, row.ruleId, row.actionId, t(`diagnostics.batch.${row.result}`)].some(value => value.toLowerCase().includes(needle))) : batch.records
        const visible = view === 'all' ? matches : matches.filter(row => (row.result === 'included') === (view === 'included'))
        return <>
          <div className={css.filters}>
            <SearchInput aria-label={t('diagnostics.batchSearch')} placeholder={t('diagnostics.searchHint')}
              value={query} onChange={event => setQuery(event.target.value)} />
            <div className={controls.segmentedFilter} role="group" aria-label={t('diagnostics.batchFilter')}>
              {views.map(key => <button key={key} type="button" aria-pressed={view === key}
                onClick={() => setView(key)}>{t(`diagnostics.view.${key}`)}</button>)}
            </div>
            <span className={css.matches} role="status">{visible.length} / {count}</span>
          </div>
          {batch.truncated && <p className={css.notice}>{t('diagnostics.batchLimit', { count })}</p>}
          {!visible.length && <p className={css.notice}>{t('diagnostics.batchNone')}</p>}
          {visible.map(record => {
            const { moduleId, ruleId, actionId, result } = record
            const id = recordKey(record)
            return <DiagnosticGroup key={id} level="record" label={`${ruleId} / ${actionId}`} caption={moduleId}
              open={selected === id} onToggle={() => select(selected === id ? undefined : id)}
              meta={<span className={css.outcome} data-result={result}>{t(`diagnostics.batch.${result}`)}</span>}>
              {() => <>
                <dl className={css.details}>
                  <dt>{t('diagnostics.module')}</dt><dd>{moduleId}</dd>
                  <dt>{t('diagnostics.rule')}</dt><dd>{ruleId}</dd>
                  <dt>{t('diagnostics.action')}</dt><dd>{actionId}</dd>
                  <dt>{t('diagnostics.channel')}</dt><dd>agent/pre-step</dd>
                </dl>
                {result !== 'included' && <p className={css.explanation}>{t(`diagnostics.reason.${result}`)}</p>}
                {onLocate && <Button ref={button} className={css.jump} icon data-action-hint={t('diagnostics.jump')}
                  aria-label={`${t('diagnostics.jump')} ${moduleId} / ${ruleId} / ${actionId} / agent/pre-step`}
                  onClick={() => onLocate({ moduleId, ruleId, actionId, channel: 'agent/pre-step', preStep: { sessionId, query, view } })}>
                  <IconLocateOutlineRegular />
                </Button>}
              </>}
            </DiagnosticGroup>
          })}
        </>
      }}
    </DiagnosticGroup>
  </div>
}
