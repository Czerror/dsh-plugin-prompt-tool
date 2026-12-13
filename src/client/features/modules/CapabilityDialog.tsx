import { useEffect, useRef, useState, type ReactNode } from 'react'
import { CAPABILITY_CATALOG, capabilityDefinition, capabilityOptionKind, parseCapabilities } from '../../../shared/capabilities/catalog.ts'
import type { CapabilityDeclaration } from '../../../shared/capabilities/catalog.ts'
import type { ModuleCapabilitySnapshot } from '../../../shared/bridge-contract.ts'
import type { CapabilityRow } from '../../data/workspace-drafts.ts'
import type { DraftsPort, ModuleActionsPort } from '../../data/store-ports.ts'
import { deepEqual } from '../../data/dirty-state.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { DialogSurface } from '../../ui/DialogSurface.tsx'
import { PublicationNotice, type PublicationView } from '../../ui/PublicationNotice.tsx'
import { Button } from '../../ui/Button.tsx'
import css from './capabilities.module.css'

function rowOf({ with: values, ...entry }: CapabilityDeclaration): CapabilityRow {
  const definition = capabilityDefinition(entry.use)
  const options = Object.fromEntries(Object.entries(values ?? {}).map(([key, value]) => {
    const kind = capabilityOptionKind(definition, key)
    return [key, kind === 'presentation' || kind === 'string' ? String(value) : JSON.stringify(value)]
  }))
  return { ...entry, options }
}

function declarationOf({ options, ...entry }: CapabilityRow): CapabilityDeclaration {
  if (entry.mode === 'inherit' || entry.mode === 'disable') return entry
  const definition = capabilityDefinition(entry.use)
  const values: Record<string, unknown> = {}
  for (const [key, text] of Object.entries(options)) {
    const kind = capabilityOptionKind(definition, key)
    if (kind !== 'string' && !text.trim()) continue
    try { values[key] = kind === 'presentation' || kind === 'string' ? text : JSON.parse(text) }
    catch { throw new TypeError(entry.use + '.' + key + ' 需要有效的 JSON 值') }
  }
  return Object.keys(values).length ? { ...entry, with: values } : entry
}

function changes(before: CapabilityRow[], after: CapabilityRow[], t: PromptToolTranslate) {
  const names = new Set([...before, ...after].map(row => row.use))
  const result: string[] = []
  for (const use of names) {
    const old = before.filter(row => row.use === use)
    const next = after.filter(row => row.use === use)
    if (deepEqual(old, next)) continue
    const operation = !old.length ? 'add' : !next.length ? 'remove' : 'update'
    result.push(t(`capability.preview.${operation}`, { name: capabilityDefinition(use).title }))
  }
  return result
}

function DeclarationFields({ t, row, disabled, update, remove }: {
  t: PromptToolTranslate
  row: CapabilityRow
  disabled: boolean
  update: (patch: Partial<CapabilityRow>) => void
  remove: () => void
}): ReactNode {
  const definition = capabilityDefinition(row.use)
  const tools = row.tools ?? definition.tools
  const configurable = row.mode !== 'disable' && row.mode !== 'inherit'
  return <fieldset disabled={disabled} className={css.entry}>
    <legend>{definition.title}</legend>
    <div className={css.bar}>
      <span>{row.use}{definition.package && ' · ' + definition.package}</span>
      <Button variant="outline" onClick={remove}>{t('capability.remove', { name: definition.title })}</Button>
    </div>
    <div className={css.fields}>
      <label>{t('form.audience.label')}
        <select value={row.audience ?? ''} onChange={event => update({ audience: event.target.value as CapabilityRow['audience'] || undefined })}>
          <option value="">{t('persona.all')}</option>
          <option value="main">{t('audience.main')}</option>
          <option value="subagent">{t('audience.subagent')}</option>
        </select>
      </label>
      <label>{t('capability.policy')}
        <select value={row.mode ?? 'ensure'} onChange={event => update({ mode: event.target.value as CapabilityRow['mode'] })}>
          {definition.modes.map(mode => <option key={mode} value={mode}>{t(`capability.${mode}`)}</option>)}
        </select>
      </label>
    </div>
    {definition.tools.length > 0 && <div role="group" aria-label={t('capability.tools')} className={css.tools}>
      {definition.selectable ? definition.tools.map(tool => <label key={tool}>
        <input type="checkbox" checked={tools.includes(tool)} onChange={event => {
          const selected = event.target.checked ? [...tools, tool] : tools.filter(name => name !== tool)
          update({ tools: selected })
        }} />{tool}</label>) : definition.tools.join(' · ')}
    </div>}
    {!configurable && Object.values(row.options).some(Boolean) && <p>{t('capability.omitOptions')}</p>}
    {configurable && definition.options.length > 0 && <details open={Object.keys(row.options).length > 0 || undefined}>
      <summary>{t('capability.options')}</summary>
      <div className={css.fields}>
        {definition.options.map(key => {
          const kind = capabilityOptionKind(definition, key)
          const value = row.options[key] ?? ''
          const change = (next: string) => {
            const options = { ...row.options, [key]: next }
            if (!next) delete options[key]
            update({ options })
          }
          return <label key={key}>{key}
            {kind === 'boolean' || kind === 'presentation'
              ? <select value={value} onChange={event => change(event.target.value)}>
                <option value="">{t('capability.default')}</option>
                {(kind === 'boolean' ? [true, false] : ['native', 'ptc']).map(item =>
                  <option key={String(item)} value={String(item)}>{String(item)}</option>)}
              </select>
              : <input value={value} inputMode={kind === 'integer' ? 'numeric' : 'text'} placeholder={kind === 'json' ? 'JSON' : t('capability.default')}
                onChange={event => change(event.target.value)} />}
          </label>
        })}
      </div>
    </details>}
  </fieldset>
}

export function CapabilityDialog({ moduleId, t, store, editable, enabled, onClose }: {
  moduleId: string
  t: PromptToolTranslate
  store: ModuleActionsPort & DraftsPort
  editable: boolean
  enabled: boolean
  onClose: () => void
}): ReactNode {
  const actions = store.moduleActions
  const drafts = store.editorDrafts.capabilities
  const [draft, setDraft] = useState(() => drafts.get(moduleId))
  const [snapshot, setSnapshot] = useState<ModuleCapabilitySnapshot>()
  const [selection, setSelection] = useState('')
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const [publication, setPublication] = useState<PublicationView>()
  const [reload, setReload] = useState(0)
  const catalog = useRef<HTMLSelectElement>(null)
  const feedback = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (!busy && (error || saved)) feedback.current?.focus()
  }, [busy, error, saved])
  useEffect(() => {
    let active = true
    setBusy(true)
    setError('')
    void actions.readCapabilities(moduleId).then(result => {
      if (!active) return
      if (result.ok && result.value.snapshot) setSnapshot(result.value.snapshot)
      else setError(result.ok ? t('card.operationFailed') : result.message ?? t('card.operationFailed'))
      setBusy(false)
    })
    return () => { active = false }
  }, [actions, moduleId, reload, t])

  const baseline = snapshot?.capabilities.map(rowOf) ?? []
  const rows = draft?.entries ?? baseline
  const conflict = snapshot && draft && draft.revision !== snapshot.revision
  const preview = draft && snapshot ? changes(baseline, rows, t) : []
  const choices = CAPABILITY_CATALOG.filter(item => !item.legacy || !snapshot?.modules.includes(item.legacy))
  const selected = choices.find(item => item.use === selection) ?? choices[0]
  const disabled = busy || !editable || !snapshot
  const edit = (entries: CapabilityRow[], revision = draft?.revision ?? snapshot?.revision) => {
    if (!revision) return
    const next = deepEqual(entries, baseline) ? undefined : { entries, revision }
    if (next) drafts.set(moduleId, next)
    else drafts.delete(moduleId)
    setDraft(next)
    setError('')
    setSaved(false)
    store.publishDrafts(moduleId)
  }
  const submit = async (retry = false) => {
    if (disabled || !snapshot || conflict) return
    setBusy(true)
    setError('')
    setSaved(false)
    try {
      const result = retry ? await actions.publishCapabilities(moduleId, snapshot.revision)
        : await actions.replaceCapabilities(moduleId, parseCapabilities(rows.map(declarationOf), snapshot.modules), snapshot.revision)
      if (!result.ok) {
        if (result.code === 'module-capability-conflict' || result.code === 'rules-conflict') setReload(n => n + 1)
        setError(result.message || t('card.operationFailed'))
        return
      }
      setPublication(result.publication)
      if (!retry) {
        drafts.delete(moduleId)
        setDraft(undefined)
        store.publishDrafts(moduleId)
      }
      if (result.value.snapshot) setSnapshot(result.value.snapshot)
      else setReload(n => n + 1)
      if (result.refreshError) setError(t('moduleSwitcher.notice.refreshFailed'))
      else setSaved(!result.publication?.pending)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally { setBusy(false) }
  }
  return <DialogSurface title={t('capability.edit') + ' · ' + moduleId} size="wide" onClose={() => { if (!busy || !snapshot) onClose() }}
    footer={<>
      <Button variant="outline" disabled={busy} onClick={() => { setSaved(false); setReload(n => n + 1) }}>{t('moduleSwitcher.name.reload')}</Button>
      <Button variant="primary" disabled={disabled || !!conflict || !draft} onClick={() => void submit()}>{t('configs.save')}</Button>
    </>}>
    <div className={css.body} aria-busy={busy}>
      {error && <p ref={feedback} tabIndex={-1} role="alert">{error}</p>}
      <PublicationNotice publication={publication} pendingLabel={t('publication.pending')} retryLabel={t('publication.retry')}
        disabled={disabled || !!conflict} onRetry={() => void submit(true)} />
      {saved && <p ref={feedback} tabIndex={-1} role="status">{t('capability.saved')}</p>}
      {!enabled && <p>{t('capability.inactive')}</p>}
      {snapshot && <>
        {snapshot.modules.length > 0 && <p>{t('capability.legacy')} · {snapshot.modules.join(', ')}</p>}
        {draft && <div className={css.bar}>
          {conflict && <div role="alert">{t('capability.conflict')}<pre>{JSON.stringify(snapshot.capabilities, null, 2)}</pre></div>}
          <span aria-live="polite">{[t('card.unsaved'), ...preview].join(' · ')}</span>
          <Button variant="outline" disabled={busy} onClick={() => edit(baseline)}>{t('capability.discard')}</Button>
          {conflict && <Button disabled={disabled} onClick={() => edit(rows, snapshot.revision)}>{t('capability.rebase')}</Button>}
        </div>}
        <div className={css.bar}>
          <select ref={catalog} aria-label={t('capability.catalog')} disabled={disabled} value={selected?.use ?? ''} onChange={event => setSelection(event.target.value)}>
            {choices.map(item => <option key={item.use} value={item.use}>{item.title} · {item.use}</option>)}
          </select>
          <Button variant="outline" disabled={disabled || !selected} onClick={() => {
            if (selected) edit([{ use: selected.use, options: {} }, ...rows])
          }}>{t('modules.addCapability')}</Button>
        </div>
        {rows.map((row, index) => <DeclarationFields key={row.use + index} t={t} row={row} disabled={disabled}
          remove={() => { edit(rows.filter((_, i) => i !== index)); catalog.current?.focus() }}
          update={patch => edit(rows.map((entry, i) => i === index ? { ...entry, ...patch } : entry))} />)}
        <strong>{t('capability.status')}</strong>
        {snapshot.status.length === 0 && <p>{t('capability.noStatus')}</p>}
        {snapshot.status.map(({ agentId, state, source, use, tools, detail }, index) =>
          <div key={index} className={css.result}>
            <strong>{t(state === 'conflict' ? 'capability.conflicted' : `capability.${state}`)}</strong>
            <span>{[agentId, use, source, tools?.join(', '), detail].filter(Boolean).join(' · ')}</span>
          </div>)}
      </>}
    </div>
  </DialogSurface>
}
