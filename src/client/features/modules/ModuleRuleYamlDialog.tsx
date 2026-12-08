import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { RuleYamlSnapshot } from '../../../shared/bridge-contract.ts'
import { bridgeCall, errorMessage } from '../../data/bridge-client.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { Button } from '../../ui/Button.tsx'
import { DialogSurface } from '../../ui/DialogSurface.tsx'
import ui from '../../ui/controls.module.css'
import css from './module-picker-cards.module.css'

export function ModuleRuleYamlDialog({ module, t, onClose }: {
  module: { id: string; name: string }
  t: PromptToolTranslate
  onClose: () => void
}): ReactNode {
  const [snapshot, setSnapshot] = useState<RuleYamlSnapshot>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const active = useRef(true)
  const pending = useRef(false)
  useLayoutEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])

  const refresh = async (): Promise<void> => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError('')
    try {
      const response = await bridgeCall('ruleYaml', { action: 'refresh', expectedModuleId: module.id }, module.id)
      if (!active.current) return
      if (response.ok) setSnapshot(response.value)
      else setError(response.message ?? t('ruleYaml.failed'))
    } catch (reason) {
      if (active.current) setError(errorMessage(reason))
    } finally {
      pending.current = false
      if (active.current) setBusy(false)
    }
  }

  const conflicts = snapshot?.files.filter(file => file.status === 'conflict').length ?? 0
  return <DialogSurface title={t('ruleYaml.title', { name: module.name })} closeLabel={t('assetImport.close')} onClose={onClose}
    description={t('ruleYaml.description')}
    footer={<Button variant="primary" shape="pill" size="md" aria-disabled={busy} onClick={() => void refresh()}>
      {t('ruleYaml.refresh')}
    </Button>}>
    <div className={css.ruleYamlContent}>
      <p><code>{module.id}/rules/</code></p>
      <p role="status" className={css.ruleYamlStatus}>
        {busy ? t('ruleYaml.refreshing') : snapshot && t('ruleYaml.files', { count: snapshot.files.length, conflicts })}
      </p>
      {error && <p role="alert" className={ui.confirmError}>{error}</p>}
      {snapshot && <ul className={css.ruleYamlFiles} aria-label={t('ruleYaml.open')}>
        {snapshot.files.map(file => <li key={file.name}>
          <code>{file.name}</code><span>{t(`ruleYaml.status.${file.status}`)}</span>
        </li>)}
      </ul>}
    </div>
  </DialogSurface>
}
