import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type { ModuleExportResult } from '../../../shared/asset-transfer.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { bridgeCall, errorMessage } from '../../data/bridge-client.ts'
import { DialogSurface } from '../../ui/DialogSurface.tsx'
import { Button } from '../../ui/Button.tsx'
import { HintTooltip } from '../../ui/HintTooltip.tsx'
import { IconChevronDownOutlineRegular, IconRefreshOutlineRegular } from '../../ui/icons.tsx'
import shared from '../../ui/controls.module.css'

export function ModuleExportDialog(props: {
  module: { id: string; name: string }
  writeBack: 'only' | 'export'
  t: PromptToolTranslate
  onClose: () => void
}): ReactNode {
  const { t, module, writeBack } = props
  const id = useId()
  const [format, setFormat] = useState<'zip' | 'definition'>('zip')
  const only = writeBack === 'only'
  const mode = only ? 'definition' : format
  const [preview, setPreview] = useState<ModuleExportResult>()
  const [phase, setPhase] = useState<'reading' | 'ready' | 'writing' | 'done' | 'error'>('reading')
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const version = useRef(0)
  const ready = useRef(false)
  const pending = useRef(false)
  const errorRef = useRef<HTMLParagraphElement>(null)
  const doneRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (phase === 'error') errorRef.current?.focus()
    if (phase === 'done') doneRef.current?.focus()
  }, [phase])
  useEffect(() => {
    const sequence = ++version.current
    ready.current = false
    setPhase('reading')
    setError('')
    setPreview(undefined)
    void bridgeCall(t, 'exportModule', { id: module.id, mode, preview: true }).then((response) => {
      if (sequence !== version.current) return
      if (!response.ok) { setError(response.message ?? t('card.operationFailed')); setPhase('error'); return }
      setPreview(response.value)
      setPhase('ready')
      ready.current = true
    })
    return () => { version.current += 1; ready.current = false }
  }, [module.id, mode, retry, t])
  const invalidate = (): void => { ready.current = false; version.current += 1; setPhase('reading') }
  const canSubmit = phase === 'ready' && preview?.revision !== undefined
  const submit = async (): Promise<void> => {
    if (!ready.current || !canSubmit || pending.current) return
    pending.current = true
    ready.current = false
    const sequence = version.current
    setPhase('writing')
    try {
      const response = await bridgeCall(t, 'exportModule', { id: module.id, mode, expectedRevision: preview.revision, writeBack })
      if (sequence !== version.current) return
      if (!response.ok) throw new Error(response.message ?? t('card.operationFailed'))
      if (!only) {
        const exported = response.value
        const bytes = exported.encoding === 'base64' ? Uint8Array.from(atob(exported.content), (char) => char.charCodeAt(0)) : exported.content
        const url = URL.createObjectURL(new Blob([bytes], { type: mode === 'zip' ? 'application/zip' : 'application/yaml' }))
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = exported.filename ?? `${module.id}.${mode === 'zip' ? 'zip' : 'module.yml'}`
        document.body.append(anchor)
        anchor.click()
        anchor.remove()
        setTimeout(() => URL.revokeObjectURL(url), 60_000)
      }
      setPhase('done')
    } catch (reason) { if (sequence === version.current) { setError(errorMessage(reason)); setPhase('error') } }
    finally { pending.current = false }
  }
  const close = (): void => { if (!pending.current) props.onClose() }
  const title = t(only ? 'assetExport.writeBackTitle' : 'assetExport.title', { name: module.name })
  return <DialogSurface title={title}
    description={t('assetExport.writeBackImpact')} closeLabel={t('rules.closePanel', { name: title })} onClose={close}
    footer={<>
      <Button ref={doneRef} variant="outline" size="md" disabled={phase === 'writing'} onClick={close}>{t(phase === 'done' ? 'assetImport.done' : 'common.cancel')}</Button>
      {phase === 'error' ? <HintTooltip label={t('assetExport.preview')}>
        <Button icon variant="primary" size="md" aria-label={t('assetExport.preview')} onClick={() => setRetry((value) => value + 1)}><IconRefreshOutlineRegular /></Button>
      </HintTooltip>
        : phase !== 'done' && <Button variant="primary" size="md" disabled={!canSubmit} onClick={() => { void submit() }}>{t(only ? 'assetExport.writeBackOnly' : 'assetExport.writeBackAndExport')}</Button>}
    </>}>
    <div className={shared.exportContent}>
      <p><code>{module.id}</code></p>
      {!only && <fieldset disabled={phase === 'writing'}>
        <legend>{t('assetExport.scope')}</legend>
        {(['zip', 'definition'] as const).map((option) => <label key={option} className={shared.exportOption}>
          <input type="radio" name={`${id}-mode`} checked={mode === option} onChange={() => { invalidate(); setFormat(option) }} />
          <span><strong>{t(`assetExport.${option}`)}</strong><small>{t(`assetExport.${option}Hint`)}</small></span>
        </label>)}
      </fieldset>}
      {phase === 'reading' && <p role="status">{t('assetExport.reading')}</p>}
      {phase === 'writing' && <p role="status">{t('assetExport.writing')}</p>}
      {error && <p ref={errorRef} tabIndex={-1} role="alert" className={shared.confirmError}>{error}</p>}
      {phase === 'done' && <p role="status">{t(only ? 'assetExport.written' : 'assetExport.downloaded')}</p>}
      {!only && preview && <>
        <details><summary><IconChevronDownOutlineRegular />{t('assetImport.files', { count: preview.files?.length ?? 0 })}</summary><ul>{preview.files?.map((file) => <li key={file.path}>{file.path} · {file.bytes} B</li>)}</ul></details>
        <p>{t('assetExport.boundary')}</p>
      </>}
    </div>
  </DialogSurface>
}
