import { useLayoutEffect, useRef, useState, type MutableRefObject, type ReactNode } from 'react'
import { canSaveDraft } from '../../data/instruction-drafts.ts'
import { instructionFileIdOf } from '../../data/prompt-config-content.ts'
import type { InstructionFilesPort } from '../../data/store-ports.ts'
import { useAutosave } from '../../data/use-autosave.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import type { PromptConfigDraft } from '../../prompt-tool-types.ts'
import { Button } from '../../ui/Button.tsx'
import { ConfirmDialog } from '../../ui/ConfirmDialog.tsx'
import { IconRefreshOutlineRegular } from '../../ui/icons.tsx'
import { InspectorText, TextInspector } from './TextInspector.tsx'
import { Switch } from '../../ui/Switch.tsx'
import css from './instruction-file-inspector.module.css'

export function InstructionFileInspector({ store, t, config, renderInstructionSettings, onClose, leaveSave }: {
  store: InstructionFilesPort
  t: PromptToolTranslate
  config: PromptConfigDraft
  renderInstructionSettings?: (config: PromptConfigDraft) => ReactNode
  onClose: (restoreFocus: boolean) => void
  leaveSave: MutableRefObject<(() => void) | undefined>
}): ReactNode {
  const reloadButton = useRef<HTMLButtonElement>(null)
  const [confirmReload, setConfirmReload] = useState(false)
  const fileId = instructionFileIdOf(config)
  const path = String(config.params?.file ?? config.params?.displayPath ?? '')
  const name = (fileId && store.instructionPolicy.policy.files?.[fileId]?.name) || path.split(/[\\/]/).pop() || config.name || config.id
  const isReadOnly = config.contentStatus !== 'ready' || config.contentConflict === true
  const controlled = config.agentControl?.enabled === false
  const autosave = useAutosave(config.id, () => {
    if (!fileId || isReadOnly || confirmReload) return
    const pool = store.getInstructionPool()
    const draft = pool.drafts.find(entry => entry.fileId === fileId)
    if (draft && (draft.saving || canSaveDraft(pool, draft))) void store.persistInstructionFiles([fileId])
  })
  useLayoutEffect(() => {
    leaveSave.current = autosave.flush
    return () => { if (leaveSave.current === autosave.flush) leaveSave.current = undefined }
  })
  if (!fileId) return null

  const text = config.text ?? ''
  const status = config.contentConflict ? t('card.chip.fileConflict')
    : config.contentStatus === 'missing' ? t('card.fileMissing') : config.contentStatus === 'too-large' ? t('card.fileTooLarge')
      : isReadOnly ? t('card.chip.fileUnavailable') : config.contentSaving ? t('card.chip.fileSaving')
        : config.contentDirty ? t('card.chip.fileDirty') : config.contentMessage ? '' : t('card.instructionSaved')
  return <TextInspector key={fileId} t={t} name={name} detail={path} count={config.contentStatus === 'ready' ? text.length : undefined}
    autosave={autosave} onClose={() => onClose(true)} suspendEscape={confirmReload} controls={<>
      <label className={css.policy}><span>{t('rules.enableInstruction')}</span>
        <Switch checked={config.enabled !== false && !controlled} label={t('card.enableAria', { name })}
          disabled={controlled || config.contentSaving || store.instructionPolicy.error !== undefined}
          onChange={enabled => { void store.updateInstructionPolicy(fileId, { enabled }) }} />
      </label>
      {renderInstructionSettings?.(config)}
      <span className={css.fileStatus} role="status" aria-atomic="true">{status}</span>
      {isReadOnly && <Button ref={reloadButton} icon data-action-hint="" aria-label={t('card.reloadFile')} disabled={config.contentSaving}
        onClick={() => { if (config.contentDirty) setConfirmReload(true); else void store.reloadInstructionFile(fileId) }}><IconRefreshOutlineRegular /></Button>}
      {!isReadOnly && config.contentDirty && config.contentMessage && <Button icon data-action-hint="" aria-label={t('rules.retrySave')} disabled={config.contentSaving}
        onClick={autosave.flush}><IconRefreshOutlineRegular /></Button>}
    </>}>
    {controlled && <p>{t('card.agentControl', { rules: config.agentControl?.controlRules.length ? ' · ' + config.agentControl.controlRules.join(', ') : '' })}</p>}
    {config.contentMessage && <p role="alert">{config.contentMessage}</p>}
    {config.contentConflict && <p>{t('card.fileConflictDetail')}</p>}
    <InspectorText label={t('rules.instructionBody')} text={text} readOnly={isReadOnly}
      onChange={next => store.patchInstructionText(fileId, next)} />
    {confirmReload && <ConfirmDialog title={t('card.reloadTitle', { name })} description={t('card.reloadDescription')}
      confirmLabel={t('card.reloadFile')} cancelLabel={t('card.cancel')} failureMessage={t('card.operationFailed')}
      returnFocusRef={reloadButton} onCancel={() => setConfirmReload(false)} onConfirm={() => store.reloadInstructionFile(fileId)} />}
  </TextInspector>
}
