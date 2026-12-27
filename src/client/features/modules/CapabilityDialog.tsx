import { isVersionConflict } from '../../data/resource-track.ts'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type Ref } from 'react'
import { CAPABILITY_CATALOG, TOOL_PRESENTATION_MODES, capabilityDefinition, capabilityOptionKind, type CapabilityDeclaration } from '../../../shared/capabilities/catalog.ts'
import { fillOnlyTemplate } from '../../../shared/capabilities/module-configuration.ts'
import type { CapabilityRow } from '../../data/capability-editor.ts'
import { capabilityEditor } from '../../data/workspace-drafts.ts'
import type { DraftsPort, HostApiPort, ModuleActionsPort } from '../../data/store-ports.ts'
import { deepEqual } from '../../data/dirty-state.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { DiagnosticGroup } from '../../ui/DiagnosticGroup.tsx'
import { DialogSurface } from '../../ui/DialogSurface.tsx'
import { HintTooltip } from '../../ui/HintTooltip.tsx'
import { IconAddOutlineRegular, IconChevronDownOutlineRegular, IconRefreshOutlineRegular, IconSaveOutlineRegular, IconTrashOutlineRegular } from '../../ui/icons.tsx'
import { PublicationNotice } from '../../ui/PublicationNotice.tsx'
import { Button } from '../../ui/Button.tsx'
import { SoulKnowledge } from './SoulKnowledge.tsx'
import css from './capabilities.module.css'

function DraftSummary({ before, after, disk, feedback, t, children }: {
  before: CapabilityRow[]
  after: CapabilityRow[]
  disk?: readonly CapabilityDeclaration[]
  feedback?: Ref<HTMLParagraphElement>
  t: PromptToolTranslate
  children: ReactNode
}): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const names = new Set([...before, ...after].map(row => row.use))
  const changes: Record<'add' | 'update' | 'remove', string[]> = { add: [], update: [], remove: [] }
  for (const use of names) {
    const old = before.filter(row => row.use === use)
    const next = after.filter(row => row.use === use)
    if (deepEqual(old, next)) continue
    const operation = !old.length ? 'add' : !next.length ? 'remove' : 'update'
    changes[operation].push(use)
  }
  const groups = (['add', 'update', 'remove'] as const).filter(operation => changes[operation].length)
  const total = changes.add.length + changes.update.length + changes.remove.length
  const label = disk ? t('capability.conflictHint') : t('capability.changes')
  return <div className={css.draft}>
    <div className={css.draftBar}>
      <p className={css.state} role={disk ? 'alert' : 'status'} tabIndex={-1} ref={feedback}
        aria-description={disk ? label : undefined}>{t(disk ? 'capability.conflict' : 'capability.unsaved')}</p>
      {(disk || total > 0) && <Button className={css.changeToggle} aria-expanded={expanded} data-action-hint={label}
        onClick={() => setExpanded(!expanded)}>
        <span className={css.counts}>{groups.map(operation => <span key={operation}>
          {t(`capability.preview.${operation}`)} <b>{changes[operation].length}</b>
        </span>)}</span>
        {total > 0 ? <span className={css.total}>{t('capability.total', { count: total })}</span> : t('capability.disk')}
        <IconChevronDownOutlineRegular />
      </Button>}
      <div className={css.actions}>{children}</div>
    </div>
    {expanded && <div className={css.changeList}>
      {groups.map(operation => <div key={operation}>
        <span>{t(`capability.preview.${operation}`)}</span>
        <span>{changes[operation].map(use => t(`capability.title.${use}`)).join(' · ')}</span>
      </div>)}
      {disk && <><strong>{t('capability.disk')}</strong>
        <pre tabIndex={0} aria-label={t('capability.disk')}>{JSON.stringify(disk, null, 2)}</pre></>}
    </div>}
  </div>
}

function DeclarationFields({ t, row, disabled, update, remove, children }: {
  children?: ReactNode
  t: PromptToolTranslate
  row: CapabilityRow
  disabled: boolean
  update: (patch: Partial<CapabilityRow>) => void
  remove: () => void
}): ReactNode {
  const definition = capabilityDefinition(row.use)
  const title = t(`capability.title.${row.use}`)
  const tools = row.tools ?? definition.tools
  const editableOptions = definition.options.filter(key => !fillOnlyTemplate(definition.legacy, key))
  const hint = [title, row.use, definition.package, !definition.selectable && definition.tools.join(' · ')].filter(Boolean).join('\n')
  const configurable = row.mode !== 'disable' && row.mode !== 'inherit'
  return <fieldset disabled={disabled} className={css.entry} aria-label={title}>
    <strong tabIndex={0} data-action-hint={hint}>{title}</strong>
    <Button icon data-danger data-action-hint="" aria-label={t('capability.remove', { name: title })} onClick={remove}>
      <IconTrashOutlineRegular />
    </Button>
    <div className={css.scope}>
      <label><span>{t('form.section.scope')}</span>
        <select value={row.audience ?? ''} onChange={event => update({ audience: event.target.value as CapabilityRow['audience'] || undefined })}>
          <option value="">{t('capability.both')}</option>
          <option value="main">{t('audience.main')}</option>
          <option value="subagent">{t('audience.subagent')}</option>
        </select>
      </label>
      <label><span>{t('capability.policy')}</span>
        <select value={row.mode ?? 'ensure'} onChange={event => update({ mode: event.target.value as CapabilityRow['mode'] })}>
          {definition.modes.map(mode => <option key={mode} value={mode}>{t(`capability.${mode}`)}</option>)}
        </select>
      </label>
    </div>
    {definition.selectable && definition.tools.length > 0 && <div role="group" aria-label={t('capability.tools')} className={css.tools}>
      {definition.tools.map(tool => <label key={tool}>
        <input type="checkbox" checked={tools.includes(tool)} onChange={event => {
          const selected = event.target.checked ? [...tools, tool] : tools.filter(name => name !== tool)
          update({ tools: selected })
        }} />{tool}</label>)}
    </div>}
    {!configurable && Object.keys(row.options).length > 0 && <p>{t('capability.omitOptions')}</p>}
    {configurable && editableOptions.length > 0 && <details open={editableOptions.some(key => Object.hasOwn(row.options, key)) || undefined}>
      <summary><IconChevronDownOutlineRegular />{t('capability.options')}</summary>
      {row.use === 'plugin.soul-maintenance' && <p>{t('knowledge.usage')}</p>}
      <div className={css.fields}>
        {editableOptions.map(key => {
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
    {children}
  </fieldset>
}

export function CapabilityDialog({ moduleId, t, store, editable, enabled, onClose }: {
  moduleId: string
  t: PromptToolTranslate
  store: ModuleActionsPort & DraftsPort & HostApiPort
  editable: boolean
  enabled: boolean
  onClose: () => void
}): ReactNode {
  const { moduleActions, editorDrafts, subscribe, publishDrafts, getDraftRevision, mountEditor } = store
  const editor = capabilityEditor(editorDrafts, moduleId)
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
    else if (error || saved || conflict) feedback.current?.focus()
  }, [busy, error, saved, conflict])

  const load = useCallback(async (discard = false, resuming = false) => {
    const canRefresh = () => !editor.reading && !editor.writing && !editor.draft && !editor.publication?.pending
    if (resuming && !canRefresh()) return
    const before = editor.snapshot
    const manual = resuming ? undefined : editor.beginRead(discard)
    if (manual) publishDrafts(moduleId)
    const result = await moduleActions.readCapabilities(moduleId)
    if (resuming && (editor.snapshot !== before || !canRefresh())) return
    const finish = manual ?? editor.beginRead()
    if (result.ok && result.value.snapshot) finish(result.value.snapshot)
    else finish(undefined, result.ok ? t('card.operationFailed') : result.message ?? t('card.operationFailed'))
    publishDrafts(moduleId)
  }, [editor, moduleActions, moduleId, publishDrafts, t])
  useEffect(() => {
    void load()
    return mountEditor(editor, () => { void load(false, true) })
  }, [editor, load, mountEditor])

  const rows = draft?.entries ?? baseline
  const choices = CAPABILITY_CATALOG.filter(item => !item.legacy || !snapshot?.modules.some(id => id.trim() === item.legacy))
  const multipleAgents = snapshot?.status.some(entry => entry.agentId !== snapshot.status[0]?.agentId)
  const selected = choices.find(item => item.use === selection) ?? choices[0]
  const disabled = reading || !editable || !snapshot
  const ledger = (row: CapabilityDeclaration) => row.use === 'plugin.soul-ledger' && row.mode !== 'disable'
  const ledgerIndex = rows.findIndex(ledger)
  const legacyLedger = snapshot?.modules.some(id => id.trim() === 'soul-ledger')
  const sessionId = store.api.currentSessionId()
  const knowledge = editable && snapshot && (legacyLedger || (ledgerIndex >= 0 && snapshot.capabilities.some(ledger)))
    ? sessionId ? <SoulKnowledge key={sessionId} moduleId={moduleId} sessionId={sessionId} t={t} disabled={busy} />
      : <p role="status">{t('knowledge.noSession')}</p>
    : null
  const edit = (entries: CapabilityRow[], rebase = false) => {
    editor.edit(entries, rebase)
    publishDrafts(moduleId)
  }
  const submit = async (retry = false) => {
    if (disabled) return
    let write: typeof editor.writing
    try {
      write = editor.beginWrite(retry, t)
      if (!write) return
      publishDrafts(moduleId)
      const result = write.capabilities
        ? await moduleActions.replaceCapabilities(moduleId, write.capabilities, write.revision)
        : await moduleActions.publishCapabilities(moduleId, write.revision)
      if (!result.ok) {
        editor.reject(write, result.message ?? t('card.operationFailed'))
        if (isVersionConflict(result)) await load()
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
  return <DialogSurface title={t('capability.edit') + ' · ' + moduleId} size="wide" compact
    closeLabel={t('rules.closePanel', { name: t('capability.edit') })} onClose={onClose}
    footer={<>
      <HintTooltip label={t('moduleSwitcher.name.reload')}>
        <Button icon aria-label={t('moduleSwitcher.name.reload')} disabled={busy} onClick={() => void load()}><IconRefreshOutlineRegular /></Button>
      </HintTooltip>
      <HintTooltip label={t('configs.save')}>
        <Button icon variant="primary" aria-label={t('configs.save')} disabled={disabled || !!writing || conflict || !draft} onClick={() => void submit()}><IconSaveOutlineRegular /></Button>
      </HintTooltip>
    </>}>
    <HintTooltip delegated><div ref={body} tabIndex={-1} className={css.body} aria-busy={busy}>
      {error && <p ref={feedback} tabIndex={-1} role="alert">{error}</p>}
      <PublicationNotice publication={publication} pendingLabel={t('publication.pending')} retryLabel={t('publication.retry')}
        disabled={disabled || !!writing} onRetry={() => void submit(true)} />
      {saved && <p ref={feedback} className={css.state} data-state="saved" tabIndex={-1} role="status">{t('capability.saved')}</p>}
      {!enabled && <p>{t('capability.inactive')}</p>}
      {snapshot && <>
        {snapshot.modules.length > 0 && <p>{t('capability.legacy')} · {snapshot.modules.join(', ')}</p>}
        {legacyLedger && knowledge}
        {draft && <DraftSummary key={snapshot.revision} t={t} before={baseline} after={rows}
          disk={conflict ? snapshot.capabilities : undefined} feedback={conflict && !error ? feedback : undefined}>
          <Button variant="outline" data-action-hint={t('capability.discardHint')} disabled={busy} onClick={() => void load(true)}>{t('capability.discard')}</Button>
          {conflict && <Button variant="primary" data-action-hint={t('capability.rebaseHint')} disabled={disabled || !!writing} onClick={() => {
            edit(rows, true)
            catalog.current?.focus()
          }}>{t('capability.rebase')}</Button>}
        </DraftSummary>}
        <div className={css.layout}>
          <div className={css.declarations}>
            <div className={css.catalog}>
              <select ref={catalog} aria-label={t('capability.catalog')} disabled={disabled} value={selected?.use ?? ''} onChange={event => setSelection(event.target.value)}>
                {choices.map(item => <option key={item.use} value={item.use}>{t(`capability.title.${item.use}`)}</option>)}
              </select>
              <Button icon aria-label={t('modules.addCapability')} data-action-hint="" disabled={disabled || !selected} onClick={() => {
                if (selected) edit([{ use: selected.use, options: {} }, ...rows])
              }}><IconAddOutlineRegular /></Button>
            </div>
            {rows.length > 0 && <div className={css.columns} aria-hidden="true">
              <span>{t('form.section.scope')}</span><span>{t('capability.policy')}</span>
            </div>}
            {rows.map((row, index) => <DeclarationFields key={row.use + index} t={t} row={row} disabled={disabled}
              remove={() => { edit(rows.filter((_, i) => i !== index)); catalog.current?.focus() }}
              update={patch => edit(rows.map((entry, i) => i === index ? { ...entry, ...patch } : entry))}>
              {!legacyLedger && index === ledgerIndex && knowledge}
            </DeclarationFields>)}
          </div>
          <section className={css.status}>
            <strong>{t('capability.status')}</strong>
            {snapshot.status.length === 0 && <p>{t('capability.noStatus')}</p>}
            {snapshot.status.map(({ agentId, state, source, use, tools, detail }, index) =>
              <DiagnosticGroup key={`${agentId}:${use}:${index}`} level="record"
                label={t(`capability.title.${use}`)} caption={multipleAgents ? agentId : undefined}
                meta={<span className={css.state} data-state={state}>
                  {t(state === 'conflict' ? 'capability.conflicted' : `capability.${state}`)}
                </span>}>
                {() => <>
                  <p>{use} · {agentId}</p>
                  {source && <p>{t('rules.source', { module: source })}</p>}
                  {tools?.length ? <p>{t('capability.tools')} · {tools.join(', ')}</p> : null}
                  {detail && <p>{detail}</p>}
                </>}
              </DiagnosticGroup>)}
          </section>
        </div>
      </>}
    </div></HintTooltip>
  </DialogSurface>
}
