import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { BridgeRequestMap, RuleYamlSnapshot } from '../../../shared/bridge-contract.ts'
import { readPublication } from '../../../shared/publication.ts'
import { errorMessage } from '../../data/bridge-client.ts'
import type { ModuleActionsPort } from '../../data/store-ports.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { Button } from '../../ui/Button.tsx'
import { DialogSurface } from '../../ui/DialogSurface.tsx'
import { PublicationNotice, type PublicationView } from '../../ui/PublicationNotice.tsx'
import { SearchInput } from '../../ui/SearchInput.tsx'
import ui from '../../ui/controls.module.css'
import css from './module-picker-cards.module.css'

type Action = BridgeRequestMap['ruleYaml']['action']

export function ModuleRuleYamlDialog({ module, t, ruleYaml, onClose }: {
  module: { id: string; name: string }
  t: PromptToolTranslate
  ruleYaml: ModuleActionsPort['ruleYaml']
  onClose: () => void
}): ReactNode {
  const [snapshot, setSnapshot] = useState<RuleYamlSnapshot>()
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState<Action>()
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [failedFiles, setFailedFiles] = useState<string[]>([])
  const [publication, setPublication] = useState<PublicationView>()
  const active = useRef(true)
  const pending = useRef(false)
  useLayoutEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])

  const run = async (action: Action): Promise<void> => {
    if (pending.current || action === 'apply' && selected.size === 0 || action === 'retryPublication' && !snapshot) return
    pending.current = true
    setBusy(action)
    setMessage('')
    setError('')
    setFailedFiles([])
    try {
      const response = await ruleYaml({ action, expectedModuleId: module.id,
        ...(action === 'apply' ? { files: [...selected] } : {}),
        ...(action === 'retryPublication' && snapshot ? { expectedDefinitionRevision: snapshot.definitionRevision } : {}),
      })
      if (!active.current) return
      if (!response.ok) {
        setFailedFiles(response.conflicts ?? [])
        setError(response.message ?? t('ruleYaml.failed'))
        return
      }
      const value = response.value
      const published = readPublication(value)
      setPublication(published)
      if (action === 'refresh') {
        setSnapshot(value)
        const names = new Set(value.files.map(file => file.name))
        setSelected(current => new Set([...current].filter(name => names.has(name))))
      } else if (action === 'apply') {
        const statuses = new Map(value.files.map(file => [file.name, file]))
        setSnapshot(current => current && { definitionRevision: value.definitionRevision,
          files: current.files.map(file => statuses.get(file.name) ?? file) })
        setSelected(new Set())
        setMessage(t(value.changed ? 'ruleYaml.saved' : 'ruleYaml.unchanged'))
        if (value.draftStatusError) setError(t('ruleYaml.draftStatusError', { reason: value.draftStatusError }))
        if (response.workbenchDraftRetained) setMessage(previous => `${previous} ${t('ruleYaml.workbenchDraftRetained')}`)
      } else if (!published.pending) {
        setMessage(t('publication.done'))
      }
    } catch (reason) {
      if (active.current) setError(errorMessage(reason))
    } finally {
      pending.current = false
      if (active.current) setBusy(undefined)
    }
  }

  const conflicts = snapshot?.files.filter(file => file.status === 'conflict').length ?? 0
  const filter = query.trim().toLowerCase()
  const files = snapshot?.files.filter(file => file.name.toLowerCase().includes(filter)) ?? []
  return <DialogSurface title={t('ruleYaml.title', { name: module.name })} closeLabel={t('assetImport.close')} onClose={onClose}
    description={t('ruleYaml.description')}
    footer={<>
      <Button variant={snapshot ? 'outline' : 'primary'} shape="pill" size="md" className={css.ruleYamlAction}
        aria-disabled={busy !== undefined} onClick={() => void run('refresh')}>
        {t('ruleYaml.refresh')}
      </Button>
      {snapshot && <Button variant="primary" shape="pill" size="md" className={css.ruleYamlAction}
        aria-disabled={busy !== undefined || selected.size === 0}
        onClick={() => void run('apply')}>{t('ruleYaml.apply', { count: selected.size })}</Button>}
    </>}>
    <div className={css.ruleYamlContent}>
      <p><code>{module.id}/rules/</code></p>
      <p role="status" className={css.ruleYamlStatus}>
        {busy ? t(`ruleYaml.busy.${busy}`) : message || (snapshot && t('ruleYaml.files', { count: snapshot.files.length, conflicts }))}
      </p>
      {error && <div role="alert" className={ui.confirmError}>
        {error}
        {failedFiles.length > 0 && <ul>{failedFiles.map(name => <li key={name}><code>{name}</code></li>)}</ul>}
      </div>}
      <PublicationNotice publication={publication} disabled={busy !== undefined} pendingLabel={t('publication.pending')}
        retryLabel={t('publication.retry')} onRetry={() => void run('retryPublication')} />
      {snapshot && <>
        <SearchInput inline value={query} aria-label={t('ruleYaml.search')} placeholder={t('ruleYaml.search')} onChange={event => setQuery(event.currentTarget.value)} />
        {files.length > 0 ? <ul className={css.ruleYamlFiles} aria-label={t('ruleYaml.open')}>
          {files.map(file => <li key={file.name}>
            <label>
              <input type="checkbox" checked={selected.has(file.name)} disabled={busy !== undefined}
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
