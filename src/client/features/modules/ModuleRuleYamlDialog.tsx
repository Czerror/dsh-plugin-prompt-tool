import { useState, type ReactNode } from 'react'
import type { BridgeValueMap } from '../../../shared/bridge-contract.ts'
import { readPublication } from '../../../shared/publication.ts'
import type { ModuleActionsPort, RuleYamlAction } from '../../data/store-ports.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { Button } from '../../ui/Button.tsx'
import { DialogSurface } from '../../ui/DialogSurface.tsx'
import { PublicationNotice } from '../../ui/PublicationNotice.tsx'
import { SearchInput } from '../../ui/SearchInput.tsx'
import ui from '../../ui/controls.module.css'
import css from './module-picker-cards.module.css'

export function ModuleRuleYamlDialog({ module, t, ruleYaml, onClose }: {
  module: { id: string; name: string }
  t: PromptToolTranslate
  ruleYaml: ModuleActionsPort['ruleYaml']
  onClose: () => void
}): ReactNode {
  const [snapshot, setSnapshot] = useState<BridgeValueMap['ruleYaml']>()
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{ message?: string; error?: string }>({})

  const run = async (request: RuleYamlAction): Promise<void> => {
    setBusy(true)
    setFeedback({})
    const response = await ruleYaml(module.id, request)
    setBusy(false)
    if (!response.ok) {
      setFeedback({ error: response.message ?? t('ruleYaml.failed') })
      return
    }
    const value = response.value
    if (request.action === 'refresh') {
      setSnapshot(value)
    } else {
      const statuses = new Map(value.files.map(file => [file.name, file]))
      setSnapshot({ ...value, files: snapshot!.files.map(file => statuses.get(file.name) ?? file) })
      if (request.action === 'apply') {
        setFeedback({ message: t(value.changed ? 'ruleYaml.saved' : 'ruleYaml.unchanged'),
          error: value.draftStatusError && t('ruleYaml.draftStatusError', { reason: value.draftStatusError }) })
      } else if (!readPublication(value).pending) {
        setFeedback({ message: t('publication.done') })
      }
    }
    if (request.action !== 'retryPublication') setSelected(new Set())
  }

  const conflicts = snapshot?.files.filter(file => file.status === 'conflict').length ?? 0
  const filter = query.trim().toLowerCase()
  const files = snapshot?.files.filter(file => file.name.toLowerCase().includes(filter)) ?? []
  return <DialogSurface title={t('ruleYaml.title', { name: module.name })} closeLabel={t('assetImport.close')} onClose={onClose}
    description={t('ruleYaml.description')}
    footer={<>
      <Button variant={snapshot ? 'outline' : 'primary'} shape="pill" size="md" disabled={busy} onClick={() => void run({ action: 'refresh' })}>
        {t('ruleYaml.refresh')}
      </Button>
      {snapshot && <Button variant="primary" shape="pill" size="md" disabled={busy || selected.size === 0}
        onClick={() => void run({ action: 'apply', files: [...selected] })}>{t('ruleYaml.apply', { count: selected.size })}</Button>}
    </>}>
    <div className={css.ruleYamlContent}>
      <p><code>{module.id}/rules/</code></p>
      <p role="status" className={css.ruleYamlStatus}>
        {busy ? t('ruleYaml.busy') : feedback.message ?? (snapshot && t('ruleYaml.files', { count: snapshot.files.length, conflicts }))}
      </p>
      {feedback.error && <p role="alert" className={ui.confirmError}>{feedback.error}</p>}
      {snapshot && <>
        <PublicationNotice publication={readPublication(snapshot)} disabled={busy} pendingLabel={t('publication.pending')}
          retryLabel={t('publication.retry')}
          onRetry={() => void run({ action: 'retryPublication', expectedDefinitionRevision: snapshot.definitionRevision })} />
        <SearchInput inline value={query} aria-label={t('ruleYaml.search')} placeholder={t('ruleYaml.search')} onChange={event => setQuery(event.currentTarget.value)} />
        {files.length > 0 ? <ul className={css.ruleYamlFiles} aria-label={t('ruleYaml.open')}>
          {files.map(file => <li key={file.name}>
            <label>
              <input type="checkbox" checked={selected.has(file.name)} disabled={busy}
                onChange={event => {
                  const checked = event.currentTarget.checked
                  setSelected(current => {
                    const next = new Set(current)
                    if (checked) next.add(file.name)
                    else next.delete(file.name)
                    return next
                  })
                }} />
              <code>{file.name}</code><span>{t(`ruleYaml.status.${file.status}`)}</span>
            </label>
          </li>)}
        </ul> : <p>{t('ruleYaml.noMatch')}</p>}
      </>}
    </div>
  </DialogSurface>
}
