import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { isModuleId } from '../../../shared/module-ids.ts'
import type { useImportPreviewFlow } from '../../data/use-import-preview-flow.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { DialogSurface } from '../../ui/DialogSurface.tsx'
import { Button } from '../../ui/Button.tsx'
import { HintTooltip } from '../../ui/HintTooltip.tsx'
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

export function ImportDialog(props: {
  t: PromptToolTranslate
  flow: ReturnType<typeof useImportPreviewFlow>
  targets: Array<{ id: string; name: string }>
  onClose: () => void
  onUse: (moduleId: string) => void
}): ReactNode {
  const { t, flow } = props
  const { phase, preview, choices, progress, resultLabel, updateChoices } = flow
  const [confirming, setConfirming] = useState(false)
  const [imageFailed, setImageFailed] = useState(false)
  const errorRef = useRef<HTMLParagraphElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const fileActions = useRef<HTMLDivElement>(null)
  const id = useId()
  const summary = preview?.summary
  const busy = phase === 'submitting'
  const complete = phase === 'complete'
  const validId = choices.targetId === undefined || (choices.targetId.length <= 128 && isModuleId(choices.targetId))
  const ready = phase === 'confirming' && preview !== undefined && validId && (choices.targetName === undefined || choices.targetName.trim().length > 0)
  const close = (): void => { if (!busy) props.onClose() }
  useEffect(() => {
    if (flow.error) errorRef.current?.focus()
    else if (phase === 'idle' && document.activeElement === document.body) fileActions.current?.querySelector('button')?.focus()
  }, [flow.error, phase])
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
  return <DialogSurface title={t('assetImport.moduleTitle')}
    closeLabel={t('assetImport.close')} onClose={close} size="wide" initialFocusRef={headingRef}
    footer={<>
      {complete ? <>
        <Button variant="outline" size="md" onClick={close}>{t('assetImport.done')}</Button>
        {flow.refreshError ? <HintTooltip label={t('assetImport.refresh')}>
          <Button icon variant="primary" size="md" aria-label={t('assetImport.refresh')} onClick={flow.retryRefresh}><IconRefreshOutlineRegular /></Button>
        </HintTooltip>
          : resultLabel !== undefined && progress.imported > 0 ? <Button variant="primary" size="md" onClick={() => { props.onUse(resultLabel); close() }}>{t('assetImport.switch')}</Button> : null}
      </> : <>
        {phase !== 'idle' && progress.total <= 1 && <Button variant="outline" size="md" disabled={busy} onClick={flow.cancel}>{t('assetImport.reselect')}</Button>}
        {progress.total > 1 && <Button variant="outline" size="md" disabled={busy} onClick={flow.skip}>{t('assetImport.skip')}</Button>}
        <Button variant="outline" size="md" disabled={busy} onClick={progress.total > 1 ? flow.end : close}>{t(progress.total > 1 ? 'assetImport.end' : 'common.cancel')}</Button>
        {(phase === 'error' || phase === 'stale') ? <HintTooltip label={t('assetImport.repreview')}>
          <Button icon variant="primary" size="md" aria-label={t('assetImport.repreview')} onClick={flow.repreview}><IconRefreshOutlineRegular /></Button>
        </HintTooltip>
          : phase !== 'idle' && <Button variant="primary" size="md" disabled={!ready} onClick={() => choices.overwrite ? setConfirming(true) : void flow.confirm()}>{confirmLabel}</Button>}
      </>}
    </>}>
    <div className={css.content} aria-busy={phase === 'reading' || busy}>
      <h2 ref={headingRef} tabIndex={-1} className={css.heading}>{t(complete ? 'assetImport.result' : phase === 'idle' ? 'assetImport.select' : 'assetImport.inspect')}</h2>
      <ol className={css.steps} aria-label={t('assetImport.steps')}>
        {(['assetImport.select', 'assetImport.inspect', 'assetImport.result'] as const).map((key, step) => <li key={key} aria-current={step === (complete ? 2 : phase === 'idle' ? 0 : 1) ? 'step' : undefined}>{t(key)}</li>)}
      </ol>
      {progress.total > 1 && !complete && <p>{t('assetImport.queue', { index: progress.index, total: progress.total })}</p>}
      {phase === 'idle' ? <>
        <p>{t('assetImport.formats')}</p><p>{t('assetImport.noWrite')}</p>
        <div ref={fileActions} className={css.actions}>
          <ImportFileButton label={t('assetImport.file')} onFiles={flow.run} />
          <ImportFileButton label={t('assetImport.folder')} directory onFiles={flow.run} />
        </div>
      </> : complete ? <>
        <p role="status">{t('assetImport.counts', { imported: progress.imported, skipped: progress.skipped, failed: progress.failed })}</p>
        {progress.failures.length > 0 && <ul>{progress.failures.map((failure, index) => <li key={index}>{failure}</li>)}</ul>}
        <PublicationNotice publication={flow.publication} onRetry={flow.retryPublication}
          pendingLabel={t('publication.pending')} retryLabel={t('publication.retry')} />
        {flow.refreshError && <p role="alert">{t('assetImport.refreshFailed', { reason: flow.refreshError })}</p>}
      </> : <>
        <p>{t('assetImport.source', { name: summary?.sourceName ?? flow.sourceName })}</p>
        {flow.sourceImage && (imageFailed ? <p>{t('assetImport.avatarUnavailable')}</p> : <img className={css.avatar} src={flow.sourceImage} alt={t('assetImport.avatar', { name: summary?.targetName ?? flow.sourceName })} onError={() => setImageFailed(true)} />)}
        {(phase === 'reading' || busy) && <p role="status">{t(busy ? 'assetImport.submitting' : 'assetImport.reading')}</p>}
        {flow.error && <p ref={errorRef} tabIndex={-1} role="alert" className={sharedCss.confirmError}>{phase === 'stale' ? `${t('assetImport.stale')} ${flow.error}` : flow.error}</p>}
        {flow.kinds !== undefined && <fieldset><legend>{t('assetImport.kind')}</legend>{flow.kinds.map((kind) => <label key={kind} className={css.option}><input type="radio" name={`${id}-kind`} checked={choices.sourceKind === kind} onChange={() => updateChoices({ sourceKind: kind })} />{t(`assetImport.kind.${kind}`)}</label>)}</fieldset>}
        {summary !== undefined && <>
          <p>{t(`assetImport.kind.${summary.kind}`)} · {t('assetImport.summary', { files: summary.files.length, bytes: summary.files.reduce((total, file) => total + file.bytes, 0), configs: summary.configCount })}</p>
          <fieldset disabled={busy} className={css.fields}>
            <legend>{t('assetImport.target')}</legend>
            <FormField label={t('assetImport.name')}><TextInput compact={false} value={choices.targetName ?? summary.targetName} onChange={(event) => updateChoices({ targetName: event.target.value })} aria-invalid={choices.targetName?.trim() === ''} /></FormField>
            <FormField label={t('assetImport.id')}><TextInput compact={false} value={choices.targetId ?? summary.targetId} onChange={(event) => updateChoices({ targetId: event.target.value })} aria-invalid={!validId} aria-describedby={!validId ? `${id}-invalid` : undefined} /></FormField>
            {!validId && <p id={`${id}-invalid`} role="alert">{t('assetImport.invalidId')}</p>}
            <label className={css.option}><input type="radio" name={`${id}-target`} checked={!choices.overwrite} onChange={() => updateChoices({ overwrite: false, targetId: undefined })} />{t('assetImport.new')}</label>
            <label className={css.option}><input type="radio" name={`${id}-target`} checked={choices.overwrite === true} disabled={props.targets.length === 0} onChange={() => updateChoices({ overwrite: true, targetId: props.targets[0]?.id })} />{t('assetImport.existing')}</label>
            {choices.overwrite && <div>{t('assetImport.existing')}<MenuSelect value={choices.targetId ?? ''} ariaLabel={t('assetImport.existing')} disabled={busy} onChange={(targetId) => updateChoices({ targetId })} options={props.targets.map((target) => ({ value: target.id, label: `${target.name} · ${target.id}` }))} /></div>}
          </fieldset>
          {replacing && <p>{impact}</p>}
          <details><summary><IconChevronDownOutlineRegular />{t('assetImport.files', { count: summary.files.length })}</summary><ul className={css.files}>{summary.files.map((file) => <li key={file.path}><span>{file.path}</span><span>{file.bytes} B · {t(replacing ? 'assetImport.replace' : 'assetImport.add')}</span></li>)}</ul></details>
          {summary.warnings.length > 0 && <details open><summary><IconChevronDownOutlineRegular />{t('assetImport.warnings')}</summary><ul>{summary.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul></details>}
        </>}
        {(preview !== undefined || flow.candidates !== undefined) && <ImportPreviewCard t={t} report={preview?.report}
          groupCharacterId={choices.promptOrderCharacterId ?? preview?.groupCharacterId} candidates={flow.candidates}
          busy={busy} onGroupChange={flow.chooseGroup} />}
        {!ready && phase === 'confirming' && <p role="status">{t('assetImport.chooseFirst')}</p>}
      </>}
    </div>
  </DialogSurface>
}
