import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useImportPreviewFlow, type ImportFlowHandlers } from '../../data/use-import-preview-flow.ts'
import { DialogSurface } from '../../ui/DialogSurface.tsx'
import { Button } from '../../ui/Button.tsx'
import { HintTooltip } from '../../ui/HintTooltip.tsx'
import { StatusBar } from '../../ui/StatusBar.tsx'
import { IconChevronDownOutlineRegular, IconFolderOpenOutlineRegular, IconRefreshOutlineRegular, IconUploadOutlineRegular } from '../../ui/icons.tsx'
import { TextInput } from '../../ui/TextInput.tsx'
import { FormField } from '../../ui/FormField.tsx'
import { MenuSelect } from '../../ui/MenuSelect.tsx'
import { ConfirmDialog } from '../../ui/ConfirmDialog.tsx'
import { PublicationNotice } from '../../ui/PublicationNotice.tsx'
import sharedCss from '../../ui/controls.module.css'
import { ImportPreviewCard } from './ImportPreviewCard.tsx'
import css from './ImportDialog.module.css'

function ImportFileButton({ label, directory, onFiles }: {
  label: string
  directory?: boolean
  onFiles: (files: File[]) => void
}): ReactNode {
  const input = useRef<HTMLInputElement>(null)
  return <>
    <input ref={input} type="file" aria-label={label} tabIndex={-1} className={sharedCss.visuallyHidden}
      {...(directory ? { webkitdirectory: '', multiple: true } : { accept: '.zip,.json,.png,.yml,.yaml' })}
      onChange={event => {
        const files = Array.from(event.currentTarget.files ?? [])
        event.currentTarget.value = ''
        if (files.length > 0) onFiles(files)
      }} />
    <Button variant="outline" size="md" onClick={() => input.current?.click()}>
      {directory ? <IconFolderOpenOutlineRegular /> : <IconUploadOutlineRegular />}{label}
    </Button>
  </>
}

export function ImportDialog(props: ImportFlowHandlers & {
  targets: Array<{ id: string; name: string }>
  onClose: () => void
  onUse: (moduleId: string) => void
}): ReactNode {
  const { t } = props
  const flow = useImportPreviewFlow(props)
  const { phase, preview, choices, targetErrors, resultLabel, updateChoices } = flow
  const [confirming, setConfirming] = useState(false)
  const [imageFailed, setImageFailed] = useState(false)
  const errorRef = useRef<HTMLParagraphElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const fileActions = useRef<HTMLDivElement>(null)
  const id = useId()
  const summary = preview?.summary
  const busy = phase === 'submitting'
  const complete = phase === 'complete'
  const currentStep = complete ? 'assetImport.result' : phase === 'idle' ? 'assetImport.select' : 'assetImport.inspect'
  const ready = phase === 'confirming' && preview !== undefined && !targetErrors
  const close = (): void => { if (!busy) props.onClose() }
  useEffect(() => {
    if (flow.error && !(document.activeElement instanceof HTMLInputElement)) errorRef.current?.focus()
    else if (phase === 'complete' || (phase !== 'idle' && document.activeElement === document.body)) headingRef.current?.focus()
    else if (phase === 'idle' && document.activeElement === document.body) fileActions.current?.querySelector('button')?.focus()
  }, [flow.error, flow.refreshError, phase])
  useEffect(() => { setConfirming(false) }, [preview?.previewRevision, phase])
  useEffect(() => { setImageFailed(false) }, [flow.sourceImage])
  const fromCharacter = summary?.kind === 'native-character' || summary?.kind === 'st-character'
  const replacing = choices.overwrite && summary?.exists
  const impact = t(fromCharacter ? 'assetImport.newHint' : 'assetImport.moduleReplace')
  const confirmLabel = replacing ? t('assetImport.update') : t(fromCharacter ? 'assetImport.createFromCharacter' : 'assetImport.createModule')
  if (confirming && summary) {
    const { targetId, targetName } = summary
    const previous = props.targets.find(target => target.id === targetId)?.name || targetId
    const target = previous === targetId ? targetId : `${previous} · ${targetId}`
    const name = previous === targetName ? target : `${target} → ${targetName}`
    return <ConfirmDialog title={replacing ? t('assetImport.overwriteTitle', { name }) : confirmLabel} description={replacing ? impact : name}
      confirmLabel={confirmLabel} cancelLabel={t('assetImport.back')}
      onCancel={() => setConfirming(false)} onConfirm={() => { setConfirming(false); void flow.confirm() }} />
  }
  const hasError = Boolean(targetErrors || flow.error || (complete && flow.refreshError))
  let status: ReactNode
  if (targetErrors) status = <>
    {targetErrors.name && <span id={`${id}-name`}>{t('moduleSwitcher.name.required')}</span>}{' '}
    {targetErrors.id && <span id={`${id}-id`}>{t('assetImport.invalidId')}</span>}
  </>
  else if (flow.error) status = phase === 'stale' ? t('assetImport.stale') : flow.error
  else if (complete) {
    const importedId = resultLabel ?? flow.sourceName
    const message = flow.refreshError
      ? t('assetImport.refreshFailed', { id: importedId, reason: flow.refreshError })
      : t('moduleSwitcher.notice.imported', { id: importedId })
    status = flow.backupPath ? t('assetImport.leftover', { message, path: flow.backupPath }) : message
  } else if (busy || phase === 'reading') status = t(busy ? 'assetImport.submitting' : 'assetImport.reading')
  else if (!preview && phase === 'confirming') status = t('assetImport.chooseFirst')
  else status = t('assetImport.noWrite')
  return <DialogSurface title={t('assetImport.moduleTitle')}
    closeLabel={t('assetImport.close')} onClose={close} size="wide" initialFocusRef={headingRef}
    footer={<>
      <StatusBar ref={errorRef} kind={hasError ? 'error' : 'ok'} role={hasError ? 'alert' : 'status'} tabIndex={flow.error ? -1 : undefined}>
        {status}
      </StatusBar>
      {complete ? <>
        <Button variant="outline" size="md" onClick={close}>{t('assetImport.done')}</Button>
        {flow.refreshError ? <HintTooltip label={t('assetImport.refresh')}>
          <Button icon variant="primary" size="md" aria-label={t('assetImport.refresh')} onClick={flow.retryRefresh}><IconRefreshOutlineRegular /></Button>
        </HintTooltip>
          : resultLabel !== undefined ? <Button variant="primary" size="md" onClick={() => { props.onUse(resultLabel); close() }}>{t('assetImport.switch')}</Button> : null}
      </> : <>
        {phase !== 'idle' && <Button variant="outline" size="md" disabled={busy} onClick={flow.cancel}>{t('assetImport.reselect')}</Button>}
        <Button variant="outline" size="md" disabled={busy} onClick={close}>{t('common.cancel')}</Button>
        {(phase === 'error' || phase === 'stale') ? <HintTooltip label={t('assetImport.repreview')}>
          <Button icon variant="primary" size="md" aria-label={t('assetImport.repreview')} onClick={flow.repreview}><IconRefreshOutlineRegular /></Button>
        </HintTooltip>
          : phase !== 'idle' && <Button variant="primary" size="md" disabled={!ready} onClick={() => choices.overwrite ? setConfirming(true) : void flow.confirm()}>{confirmLabel}</Button>}
      </>}
    </>}>
    <div className={css.content} aria-busy={phase === 'reading' || busy}>
      <ol className={css.steps} aria-label={t('assetImport.steps')}>
        {(['assetImport.select', 'assetImport.inspect', 'assetImport.result'] as const).map(key =>
          <li key={key} aria-current={key === currentStep ? 'step' : undefined}>
            {key === currentStep ? <h2 ref={headingRef} tabIndex={-1}>{t(key)}</h2> : t(key)}
          </li>)}
      </ol>
      {phase === 'idle' ? <>
        <p>{t('assetImport.formats')}</p>
        <div ref={fileActions} className={css.actions}>
          <ImportFileButton label={t('assetImport.file')} onFiles={flow.run} />
          <ImportFileButton label={t('assetImport.folder')} directory onFiles={flow.run} />
        </div>
      </> : complete ? <PublicationNotice publication={flow.publication} onRetry={flow.retryPublication}
        pendingLabel={t('publication.pending')} retryLabel={t('publication.retry')} /> : <>
        <p>{t('assetImport.source', { name: summary?.sourceName ?? flow.sourceName })}</p>
        {flow.sourceImage && (imageFailed ? <p>{t('assetImport.avatarUnavailable')}</p> : <img className={css.avatar} src={flow.sourceImage} alt={t('assetImport.avatar', { name: summary?.targetName ?? flow.sourceName })} onError={() => setImageFailed(true)} />)}
        {flow.kinds !== undefined && <fieldset><legend>{t('assetImport.kind')}</legend>{flow.kinds.map((kind) => <label key={kind} className={css.option}><input type="radio" name={`${id}-kind`} checked={choices.sourceKind === kind} onChange={() => updateChoices({ sourceKind: kind })} />{t(`assetImport.kind.${kind}`)}</label>)}</fieldset>}
        {summary !== undefined && <>
          <p>{t(`assetImport.kind.${summary.kind}`)} · {t('assetImport.summary', { files: summary.files.length, bytes: summary.files.reduce((total, file) => total + file.bytes, 0), configs: summary.configCount })}</p>
          <fieldset disabled={busy} className={css.fields}>
            <legend>{t('assetImport.target')}</legend>
            <FormField label={t('assetImport.name')}>
              <TextInput compact={false} aria-invalid={targetErrors?.name} aria-describedby={targetErrors?.name ? `${id}-name` : undefined}
                value={choices.targetName ?? summary.targetName} onChange={event => updateChoices({ targetName: event.target.value })} />
            </FormField>
            <FormField label={t('assetImport.id')}>
              <TextInput compact={false} aria-invalid={targetErrors?.id} aria-describedby={targetErrors?.id ? `${id}-id` : undefined}
                value={choices.targetId ?? summary.targetId} onChange={event => updateChoices({ targetId: event.target.value })} />
            </FormField>
            <label className={css.option}><input type="radio" name={`${id}-target`} checked={!choices.overwrite} onChange={() => updateChoices({ overwrite: false, targetId: undefined })} />{t('assetImport.new')}</label>
            <label className={css.option}><input type="radio" name={`${id}-target`} checked={choices.overwrite === true} disabled={props.targets.length === 0} onChange={() => updateChoices({ overwrite: true, targetId: props.targets[0]?.id })} />{t('assetImport.existing')}</label>
            {choices.overwrite && <MenuSelect className={css.target} value={choices.targetId ?? ''} ariaLabel={t('assetImport.existing')}
              disabled={busy} onChange={targetId => updateChoices({ targetId })}
              options={props.targets.map(target => ({ value: target.id, label: `${target.name} · ${target.id}` }))} />}
          </fieldset>
          {replacing && <p className={css.impact}>{impact}</p>}
          <details><summary><IconChevronDownOutlineRegular />{t('assetImport.files', { count: summary.files.length })}</summary><ul className={css.files}>{summary.files.map((file) => <li key={file.path}><span>{file.path}</span><span>{file.bytes} B · {t(replacing ? 'assetImport.replace' : 'assetImport.add')}</span></li>)}</ul></details>
          {summary.warnings.length > 0 && <details open><summary><IconChevronDownOutlineRegular />{t('assetImport.warnings')}</summary><ul>{summary.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul></details>}
        </>}
        {(preview?.report !== undefined || flow.candidates !== undefined) && <ImportPreviewCard t={t} report={preview?.report}
          groupCharacterId={choices.promptOrderCharacterId ?? preview?.groupCharacterId} candidates={flow.candidates}
          busy={busy} onGroupChange={flow.chooseGroup} />}
      </>}
    </div>
  </DialogSurface>
}
