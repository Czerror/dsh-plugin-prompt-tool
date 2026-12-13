import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { CAPABILITY_CATALOG, TOOL_PRESENTATION_MODES, capabilityDefinition, capabilityOptionKind } from '../../../shared/capabilities/catalog.ts'
import type { CapabilityRow } from '../../data/capability-editor.ts'
import { capabilityEditor } from '../../data/workspace-drafts.ts'
import type { DraftsPort, ModuleActionsPort } from '../../data/store-ports.ts'
import { deepEqual } from '../../data/dirty-state.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { DialogSurface } from '../../ui/DialogSurface.tsx'
import { PublicationNotice } from '../../ui/PublicationNotice.tsx'
import { Button } from '../../ui/Button.tsx'
import css from './capabilities.module.css'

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
      <label>{t('form.section.scope')}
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
    {!configurable && Object.keys(row.options).length > 0 && <p>{t('capability.omitOptions')}</p>}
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
                {(kind === 'boolean' ? [true, false] : TOOL_PRESENTATION_MODES).map(item =>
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
  const { moduleActions, editorDrafts, subscribeDrafts, publishDrafts, getDraftRevision } = store
  const editor = capabilityEditor(editorDrafts, moduleId)
  const subscribe = useCallback((listener: () => void) => subscribeDrafts(listener, moduleId), [subscribeDrafts, moduleId])
  const revision = () => getDraftRevision(moduleId)
  useSyncExternalStore(subscribe, revision, revision)
  const { snapshot, draft, conflict, baseline, reading, writing, error, saved, publication } = editor
  const [selection, setSelection] = useState('')
  const body = useRef<HTMLDivElement>(null)
  const catalog = useRef<HTMLSelectElement>(null)
  const feedback = useRef<HTMLParagraphElement>(null)
  const busy = reading || !!writing
  useEffect(() => {
    if (busy) body.current?.focus({ preventScroll: true })
    else if (error || saved) feedback.current?.focus()
  }, [busy, error, saved])

  const load = useCallback(async (discard = false) => {
    const finish = editor.beginRead(discard)
    publishDrafts(moduleId)
    const result = await moduleActions.readCapabilities(moduleId)
    if (result.ok && result.value.snapshot) finish(result.value.snapshot)
    else finish(undefined, result.ok ? t('card.operationFailed') : result.message ?? t('card.operationFailed'))
    publishDrafts(moduleId)
  }, [editor, moduleActions, moduleId, publishDrafts, t])
  useEffect(() => { void load() }, [load])

  const rows = draft?.entries ?? baseline
  const preview = draft && snapshot ? changes(baseline, rows, t) : []
  const choices = CAPABILITY_CATALOG.filter(item => !item.legacy || !snapshot?.modules.some(id => id.trim() === item.legacy))
  const selected = choices.find(item => item.use === selection) ?? choices[0]
  const disabled = reading || !editable || !snapshot
  const edit = (entries: CapabilityRow[], rebase = false) => {
    editor.edit(entries, rebase)
    publishDrafts(moduleId)
  }
  const submit = async (retry = false) => {
    if (disabled) return
    let write: typeof editor.writing
    try {
      write = editor.beginWrite(retry)
      if (!write) return
      publishDrafts(moduleId)
      const result = write.capabilities
        ? await moduleActions.replaceCapabilities(moduleId, write.capabilities, write.revision)
        : await moduleActions.publishCapabilities(moduleId, write.revision)
      if (!result.ok) {
        editor.reject(write, result.message ?? t('card.operationFailed'))
        if (result.code === 'module-capability-conflict' || result.code === 'rules-conflict') await load()
        return
      }
      editor.commit(write, result.value.snapshot, result.publication, result.refreshError ? t('moduleSwitcher.notice.refreshFailed') : '')
      if (!result.value.snapshot) await load()
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      if (write) editor.reject(write, message)
      else editor.error = message
    } finally { publishDrafts(moduleId) }
  }
  return <DialogSurface title={t('capability.edit') + ' · ' + moduleId} size="wide" onClose={onClose}
    footer={<>
      <Button variant="outline" disabled={busy} onClick={() => void load()}>{t('moduleSwitcher.name.reload')}</Button>
      <Button variant="primary" disabled={disabled || !!writing || conflict || !draft} onClick={() => void submit()}>{t('configs.save')}</Button>
    </>}>
    <div ref={body} tabIndex={-1} className={css.body} aria-busy={busy}>
      {error && <p ref={feedback} tabIndex={-1} role="alert">{error}</p>}
      <PublicationNotice publication={publication} pendingLabel={t('publication.pending')} retryLabel={t('publication.retry')}
        disabled={disabled || !!writing} onRetry={() => void submit(true)} />
      {saved && <p ref={feedback} tabIndex={-1} role="status">{t('capability.saved')}</p>}
      {!enabled && <p>{t('capability.inactive')}</p>}
      {snapshot && <>
        {snapshot.modules.length > 0 && <p>{t('capability.legacy')} · {snapshot.modules.join(', ')}</p>}
        {draft && <div className={css.bar}>
          {conflict && <div role="alert">{t('capability.conflict')}<pre>{JSON.stringify(snapshot.capabilities, null, 2)}</pre></div>}
          <span aria-live="polite">{[t('card.unsaved'), ...preview].join(' · ')}</span>
          <Button variant="outline" disabled={busy} onClick={() => void load(true)}>{t('capability.discard')}</Button>
          {conflict && <Button disabled={disabled || !!writing} onClick={() => edit(rows, true)}>{t('capability.rebase')}</Button>}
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
