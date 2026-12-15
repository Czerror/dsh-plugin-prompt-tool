import type { ReactNode } from 'react'
import type { StConversionReport } from '../../../shared/bridge-contract.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import type { ImportOrderCandidates } from '../../prompt-tool-types.ts'
import { MenuSelect } from '../../ui/MenuSelect.tsx'
import sharedCss from '../../ui/controls.module.css'
import css from './ImportDialog.module.css'

export function ImportPreviewCard(props: {
  t: PromptToolTranslate
  report?: StConversionReport
  groupCharacterId?: string
  candidates?: ImportOrderCandidates
  busy: boolean
  onGroupChange: (characterId: string) => void
}): ReactNode {
  const { t, report, candidates, busy } = props
  const candidateMode = candidates !== undefined
  const groups = report?.orderGroups ?? []
  const warnings = report?.diagnostics.filter((item) => item.severity === 'warning') ?? []
  const infos = report?.diagnostics.filter((item) => item.severity === 'info') ?? []
  const excluded = report?.entries.filter((entry) => entry.classification === 'excluded') ?? []
  const selectedGroup = props.groupCharacterId ?? groups.find((group) => group.selected)?.characterId ?? groups[0]?.characterId ?? ''
  const lossy = (report?.summary.degraded ?? 0) + (report?.summary.unsupported ?? 0) + (report?.summary.excluded ?? 0)
  const hasFindings = warnings.length > 0 || infos.length > 0 || excluded.length > 0 || lossy > 0
  const groupOption = (id: string, entries: number): { value: string; label: string } =>
    ({ value: id, label: t('importPreview.groupOption', { id, entries }) })
  const location = (source?: string, target?: string): ReactNode =>
    (source === undefined && target === undefined)
      ? null
      : (
        <small className={css.previewLocation}>
          {source === undefined ? null : t('importPreview.diagSource', { source })}
          {source !== undefined && target !== undefined ? ' · ' : null}
          {target === undefined ? null : t('importPreview.diagTarget', { target })}
        </small>
      )
  return (
    <div className={sharedCss.section}>
      <div className={css.sectionHeading}>
        <div>
          <h2>{t('importPreview.title')}</h2>
          {candidateMode
            ? <p>{t('importPreview.needsGroup', { source: candidates.sourceName ?? '' })}</p>
            : (
              <p>
                {report === undefined
                  ? null
                  : t('importPreview.summary', {
                    inputs: report.summary.inputs, converted: report.summary.converted, disabled: report.summary.disabled,
                    degraded: report.summary.degraded, unsupported: report.summary.unsupported, excluded: report.summary.excluded,
                  })}
              </p>
            )}
        </div>
      </div>
      {candidateMode && (
        <div>
          <span>{t('importPreview.groups')}</span>
          <MenuSelect
            value=""
            options={candidates.candidates.map((candidate) => groupOption(candidate.characterId, candidate.entries))}
            onChange={props.onGroupChange}
            ariaLabel={t('importPreview.groupsAria')}
            placeholder={t('importPreview.pickGroup')}
            disabled={busy}
          />
        </div>
      )}
      {!candidateMode && groups.length > 1 && (
        <div>
          <span>{t('importPreview.groups')}</span>
          <MenuSelect value={selectedGroup} options={groups.map((group) => groupOption(group.characterId, group.entries))}
            onChange={props.onGroupChange} ariaLabel={t('importPreview.groupsAria')} disabled={busy} />
        </div>
      )}
      {!candidateMode && report !== undefined && warnings.length > 0 && (
        <div className={css.previewGroup}>
          <p className={css.previewGroupTitle}>{t('importPreview.review', { count: warnings.length })}</p>
          <ul className={css.previewList} data-preview-warnings tabIndex={0} aria-label={t('importPreview.reviewAria', { count: warnings.length })}>
            {warnings.map((item) => (
              <li className={css.previewItem} key={`${item.code}:${item.entryId ?? ''}`}>
                {item.message}
                {location(item.entryId, item.targetId)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {!candidateMode && report !== undefined && infos.length > 0 && (
        <div className={css.previewGroup}>
          <p className={css.previewGroupTitle}>{t('importPreview.info', { count: infos.length })}</p>
          <ul className={css.previewList} data-preview-infos tabIndex={0} aria-label={t('importPreview.infoAria', { count: infos.length })}>
            {infos.map((item) => (
              <li className={css.previewItem} key={`${item.code}:${item.entryId ?? ''}`}>
                {item.message}
                {location(item.entryId, item.targetId)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {!candidateMode && report !== undefined && excluded.length > 0 && (
        <div className={css.previewGroup}>
          <p className={css.previewGroupTitle}>{t('importPreview.excluded', { count: excluded.length })}</p>
          <ul className={css.previewList} data-preview-excluded tabIndex={0} aria-label={t('importPreview.excludedAria', { count: excluded.length })}>
            {excluded.map((entry, index) => (
              <li className={css.previewItem} key={`${entry.sourceId}:${index}`}>
                {t('importPreview.excludedItem', { source: entry.sourceId, codes: entry.codes.join(', ') })}
                {location(entry.sourceName)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {!candidateMode && report !== undefined && !hasFindings && <p>{t('importPreview.none')}</p>}
      {!candidateMode && report?.truncated === true && (
        <p>
          {t('importPreview.truncated', {
            entries: report.entries.length,
            diagnostics: report.diagnostics.length,
            inputs: report.summary.inputs,
          })}
        </p>
      )}
    </div>
  )
}
