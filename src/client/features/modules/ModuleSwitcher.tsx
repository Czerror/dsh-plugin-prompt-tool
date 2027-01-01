import { memo, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useAutosave } from '../../data/use-autosave.ts'
import { isVersionConflict } from '../../data/resource-track.ts'
import {
  IconAddOutlineRegular, IconChevronDownOutlineRegular, IconCloseFillRegular, IconCopyOutlineRegular, IconDownloadOutlineRegular,
  IconEditOutlineRegular, IconFolderOpenOutlineRegular, IconRefreshOutlineRegular, IconSettingsOutlineRegular,
  IconTrashOutlineRegular, IconTreeOutlineRegular, IconUploadOutlineRegular, IconWriteBackOutlineRegular,
} from '../../ui/icons.tsx'
import type { ModuleActions, ModuleActionResult } from '../../data/module-actions.ts'
import { previewAsset, commitAsset } from '../../data/asset-import.ts'
import { poolDirty } from '../../data/workspace-drafts.ts'
import { invalidateImportedTools } from '../../data/tools-editor.ts'
import type { DraftsPort, ModuleActionsPort, ModuleFactsPort, NoticePort } from '../../data/store-ports.ts'
import { capabilityLabel, type PromptToolTranslate } from '../../locales.ts'
import { OFFICIAL_RECIPE_ROWS } from '../../../shared/capabilities/module-configuration.ts'
import type { ModuleSummary } from '../../../shared/bridge-contract.ts'
import { DialogSurface } from '../../ui/DialogSurface.tsx'
import { ConfirmDialog } from '../../ui/ConfirmDialog.tsx'
import { HintTooltip } from '../../ui/HintTooltip.tsx'
import { ImportDialog } from './ImportDialog.tsx'
import { ModuleExportDialog } from './ModuleExportDialog.tsx'
import { CapabilityDialog } from './CapabilityDialog.tsx'
import type { ImportFlowHandlers } from '../../data/use-import-preview-flow.ts'
import { Switch } from '../../ui/Switch.tsx'
import { Button } from '../../ui/Button.tsx'
import { PublicationNotice } from '../../ui/PublicationNotice.tsx'
import { TextInput } from '../../ui/TextInput.tsx'
import styles from '../../ui/controls.module.css'
import css from './module-picker-cards.module.css'

function ModuleNameEditor(props: {
  module: ModuleSummary; actions: ModuleActions; t: PromptToolTranslate
  onClose: (restoreFocus: boolean) => void
  onSaved: (result: ModuleActionResult<unknown>) => void
  onFailure: (message: string) => void
}): ReactNode {
  const { module, t } = props
  const [name, setName] = useState(module.name)
  const [revision, setRevision] = useState<string>()
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const activeRef = useRef(true)
  const baselineRef = useRef(module.name)
  const inputRef = useRef<HTMLInputElement>(null)
  const editorRef = useRef<HTMLDivElement>(null)
  const errorId = useId()
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<string>()
  useEffect(() => {
    let active = true
    activeRef.current = true
    void props.actions.readName(module.id).then((result) => {
      if (!active) return
      if (result.ok) { baselineRef.current = result.value.name; setName(result.value.name); setRevision(result.value.revision); setLoaded(true) }
      else setError(result.message ?? t('moduleSwitcher.name.readFailed'))
    })
    return () => { active = false; activeRef.current = false }
  }, [module.id, props.actions, t])
  useEffect(() => { inputRef.current?.focus() }, [])
  useEffect(() => {
    if (revision !== undefined && document.activeElement === inputRef.current) inputRef.current?.select()
  }, [revision])
  const close = (): void => {
    activeRef.current = false
    props.onClose(editorRef.current?.contains(document.activeElement) === true)
  }
  const save = async (): Promise<void> => {
    if (!activeRef.current || busyRef.current) return
    if (!loaded && error === undefined) { close(); return }
    if (revision === undefined) return
    if (name.trim().length === 0) { setError(t('moduleSwitcher.name.required')); return }
    if (name.trim() === baselineRef.current) { close(); return }
    busyRef.current = true; setBusy(true); setError(undefined)
    const result = await props.actions.rename(module.id, name, revision)
    if (result.ok) {
      if (activeRef.current) close()
      props.onSaved(result)
    } else {
      const message = result.message ?? t('moduleSwitcher.name.saveFailed')
      if (!activeRef.current) { props.onFailure(message); return }
      if (isVersionConflict(result)) setRevision(undefined)
      setError(message)
      busyRef.current = false; setBusy(false)
    }
  }
  const reload = async (): Promise<void> => {
    if (busyRef.current) return
    busyRef.current = true; setBusy(true)
    inputRef.current?.focus()
    const result = await props.actions.readName(module.id)
    if (!activeRef.current) return
    if (result.ok) {
      if (!loaded) setName(result.value.name)
      baselineRef.current = result.value.name
      setRevision(result.value.revision); setLoaded(true); setError(undefined)
    } else setError(result.message ?? t('moduleSwitcher.name.readFailed'))
    busyRef.current = false; setBusy(false)
  }
  const autosave = useAutosave(module.id, () => void save())
  return <div ref={editorRef} className={css.nameEditor} aria-busy={busy || (!loaded && error === undefined)}
    onFocus={autosave.onFocus}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) autosave.flush() }}
    onKeyDown={event => {
      if (event.key !== 'Escape' && (event.key !== 'Enter' || event.target !== inputRef.current)) return
      event.stopPropagation()
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
      event.preventDefault()
      if (event.key === 'Enter') autosave.flush()
      else if (!busyRef.current) close()
    }}>
    <TextInput ref={inputRef} value={name} aria-label={t('moduleSwitcher.name.label')}
      aria-invalid={error !== undefined} aria-describedby={error === undefined ? undefined : errorId}
      onCompositionStart={autosave.onCompositionStart} onCompositionEnd={autosave.onCompositionEnd}
      readOnly={busy || !loaded} onChange={(event) => { setName(event.target.value); if (revision !== undefined) setError(undefined) }} />
    <Button icon data-action-hint="" aria-label={t('common.cancel')} disabled={busy}
      onMouseDown={event => event.preventDefault()} onClick={close}><IconCloseFillRegular /></Button>
    {error !== undefined && <span id={errorId} className={css.warning} role="alert">{error}</span>}
    {error !== undefined && revision === undefined && <Button icon data-action-hint="" aria-label={t('moduleSwitcher.name.reload')}
      disabled={busy} onClick={() => void reload()}><IconRefreshOutlineRegular /></Button>}
  </div>
}

const ModelRuleWarning = memo(function ModelRuleWarning({ store, t, moduleId, id, overridden }: {
  store: DraftsPort; t: PromptToolTranslate; moduleId: string; id: string; overridden: boolean
}): ReactNode {
  const conflict = () => {
    const draft = store.editorDrafts.rules.get(moduleId)
    if (!draft?.loaded && draft?.invalidated !== 'settings') return overridden
    const revisions = draft.remote?.revisions ?? draft.revisions
    return revisions ? Object.hasOwn(revisions.rules, id) : overridden
  }
  const visible = useSyncExternalStore(store.subscribe, conflict, conflict)
  return visible ? <p role="alert" className={css.warning}>{t('moduleSwitcher.modelRuleConflict', { id })}</p> : null
})

export const ModulePickerCards = memo(function ModulePickerCards(props: {
  store: ModuleActionsPort & ModuleFactsPort & NoticePort & DraftsPort
  t: PromptToolTranslate
  open: boolean
  query: string
  search: ReactNode
  feedback: ReactNode
  scope: string
  onBrowse: (moduleId: string, ruleKey?: string) => void
  onManageRefs: (moduleId: string) => void
}): ReactNode {
  const { store, t, open } = props
  const { getEnableState } = store.moduleActions
  const enableState = useSyncExternalStore(store.subscribe, getEnableState, getEnableState)
  const modules = store.meta.modules ?? []
  const templates = store.meta.builtinTemplates ?? []
  const [confirmingDelete, setConfirmingDelete] = useState<ModuleSummary>()
  const [pickerOpen, setPickerOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [exportTarget, setExportTarget] = useState<{ id: string; name: string; writeBack: 'only' | 'export' }>()
  const [nameTarget, setNameTarget] = useState<string>()
  const renameTrigger = useRef<HTMLButtonElement>(null)
  const renameDisclosure = useRef<HTMLButtonElement>(null)
  const [capabilityTarget, setCapabilityTarget] = useState<string>()
  const [status, setStatus] = useState('all')
  const [expandedModule, setExpandedModule] = useState<string>()
  const query = props.query.trim().toLowerCase()
  const visibleModules = useMemo(() => {
    if (!open) return []
    if (!query && status === 'all') return modules
    return modules.filter(module => (!query || `${module.id} ${module.name} ${module.description ?? ''}`.toLowerCase().includes(query))
      && (status === 'all' || (module.enabled === true) === (status === 'on')))
  }, [modules, open, query, status])
  const filtersRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!nameTarget || visibleModules.some(module => module.id === nameTarget && editable(module))) return
    setNameTarget(undefined)
    if (document.activeElement === document.body) filtersRef.current?.querySelector<HTMLElement>('button[aria-pressed=true]')?.focus({ preventScroll: true })
  }, [nameTarget, visibleModules])
  const [creating, setCreating] = useState(false)
  const [publicationRetry, setPublicationRetry] = useState<{ error?: string; run: () => Promise<ModuleActionResult<unknown>> }>()
  const creatingRef = useRef(false)
  const report = (result: ModuleActionResult<unknown>, success: string, failure: string, retry?: () => Promise<ModuleActionResult<unknown>>): void => {
    if (!result.ok) { store.showNotice('error', failure); return }
    if (result.publication?.pending) {
      setPublicationRetry(retry === undefined ? undefined : { error: result.publication.error, run: retry })
      store.showNotice('error', result.publication.error ?? t('publication.pending'))
      return
    }
    if (result.refreshError === undefined) store.showNotice('ok', success)
    else store.showNotice('error', t('moduleSwitcher.notice.listRefreshFailed', { status: success }))
  }

  const importHandlers: ImportFlowHandlers = {
    t,
    preview: (request) => previewAsset('importModulePackage', request, t),
    commit: async (preview) => {
      const targetId = preview.summary?.targetId
      if (preview.overwrite && targetId !== undefined && poolDirty(store.editorDrafts, targetId)) {
        return { ok: false, message: t('assetImport.draftBlocked') }
      }
      const committed = await commitAsset('importModulePackage', preview, t)
      if (committed.ok && committed.label !== undefined) {
        invalidateImportedTools(store, committed.label)
        await store.reloadModuleVariables(committed.label)
      }
      return committed
    },
    refresh: store.moduleActions.refresh,
  }

  const deleteModule = async (id: string): Promise<void> => {
    const res = await store.moduleActions.remove(id)
    if (res.ok) {
      if (res.publication?.pending) {
        setPublicationRetry({ error: res.publication.error, run: () => store.moduleActions.retryDelete(id) })
        store.showNotice('error', res.publication.error ?? t('publication.pending'))
        setConfirmingDelete((current) => current?.id === id ? undefined : current)
        return
      }
      const backupPath = res.value.backupPath
      const refreshError = res.refreshError
      if (backupPath !== undefined || refreshError !== undefined) {
        const message = backupPath === undefined
          ? t('moduleSwitcher.notice.deleted', { id })
          : t('moduleSwitcher.notice.deletedWithBackup', { id, path: backupPath })
        store.showNotice(refreshError === undefined ? 'ok' : 'error',
          refreshError === undefined ? message : `${t('moduleSwitcher.notice.refreshFailed')} ${message}`)
      } else {
        report(res, t('moduleSwitcher.notice.deleted', { id }), '')
      }
      setConfirmingDelete((current) => current?.id === id ? undefined : current)
    } else {
      throw new Error(t('moduleSwitcher.notice.deleteFailed', { reason: res.message ?? t('store.bridgeUnavailable') }))
    }
  }

  const duplicateModule = async (id: string): Promise<void> => {
    const res = await store.moduleActions.duplicate(id)
    report(res, res.ok ? t('moduleSwitcher.notice.duplicated', { id: res.value.id }) : '',
      res.ok ? '' : t('moduleSwitcher.notice.duplicateFailed', { reason: res.message ?? t('store.bridgeUnavailable') }),
      () => store.moduleActions.retryDuplicate(id))
  }

  const openLocation = async (id: string): Promise<void> => {
    const res = await store.moduleActions.open(id)
    if (res.ok) {
      store.showNotice('ok', t('moduleSwitcher.notice.opened', { path: res.value.path }))
    } else {
      store.showNotice('error', t('moduleSwitcher.notice.openFailed', { reason: res.message ?? t('store.bridgeUnavailable') }))
    }
  }

  const cloneModule = async (id: string, autoSuffix = false): Promise<void> => {
    if (creatingRef.current) return
    creatingRef.current = true; setCreating(true)
    try {
      const res = await store.moduleActions.clone(id, autoSuffix)
      if (res.ok) setPickerOpen(false)
      report(res, res.ok ? t('moduleSwitcher.notice.cloned', { id: res.value.id }) : '',
        res.ok ? '' : t('moduleSwitcher.notice.cloneFailed', { reason: res.message ?? t('store.bridgeUnavailable') }),
        () => store.moduleActions.retryClone(res.ok ? res.value.id : id))
    } finally { creatingRef.current = false; setCreating(false) }
  }

  const createBlankModule = async (): Promise<void> => {
    if (creatingRef.current) return
    creatingRef.current = true; setCreating(true)
    try {
      const id = await store.createModule()
      if (id !== undefined) setPickerOpen(false)
    } finally { creatingRef.current = false; setCreating(false) }
  }

  const setModuleEnabled = async (id: string, enabled: boolean): Promise<void> => {
    const { busy, refreshFailed } = getEnableState()
    if (busy || refreshFailed) return
    const action = document.activeElement
    const res = await store.moduleActions.enable(id, enabled)
    if (res.ok && !res.refreshError && !res.publication?.pending) {
      store.showNotice('ok', t(enabled ? 'moduleSwitcher.notice.enabled' : 'moduleSwitcher.notice.disabled', { id }))
    }
    requestAnimationFrame(() => {
      if (document.activeElement !== document.body || !(action instanceof HTMLElement)) return
      if (action.getClientRects().length) action.focus({ preventScroll: true })
      else if (!action.isConnected) filtersRef.current?.querySelector<HTMLElement>('button[aria-pressed=true]')?.focus({ preventScroll: true })
    })
  }

  const deleteTarget = confirmingDelete
  const retryList = enableState.refreshFailed && !enableState.publication?.pending
  return (
    <>
      {open && <div className={css.collection}>
      <div className={css.header}>
        <h2>{t('rules.sidebarModules')}</h2>
        <div className={styles.listStatus} role="status">
          {retryList ? props.feedback : enableState.busy && t('rules.moduleChanging')}
        </div>
        <Button icon variant="primary" aria-label={t('moduleSwitcher.new')} data-action-hint="" aria-haspopup="dialog" onClick={() => setPickerOpen(true)}><IconAddOutlineRegular /></Button>
        <Button icon aria-label={t('assetImport.moduleTitle')} data-action-hint="" aria-haspopup="dialog" onClick={() => setImportOpen(true)}><IconUploadOutlineRegular /></Button>
      </div>
      <div className={css.filterRow}>
        {props.search}
        <div ref={filtersRef} className={styles.segmentedFilter} role="group" aria-label={t('rules.moduleFilter')}>
          {[
            { value: 'all', label: t('configs.view.all') }, { value: 'on', label: t('moduleSwitcher.enabled') }, { value: 'off', label: t('rules.moduleDisabled') },
          ].map(option => <button key={option.value} type="button"
            aria-pressed={option.value === status} onClick={() => setStatus(option.value)}>{option.label}</button>)}
        </div>
      </div>
      {!retryList && props.feedback}
      {store.meta.moduleWarnings?.map(message => <p key={message} role="alert" className={css.warning}>{message}</p>)}
      {publicationRetry && <PublicationNotice publication={{ pending: true, error: publicationRetry.error }}
        pendingLabel={t('publication.pending')} retryLabel={t('publication.retry')}
        onRetry={() => { void publicationRetry.run().then((result) => {
          if (result.ok && result.publication?.pending !== true) {
            setPublicationRetry(undefined)
            report(result, t('publication.done'), '')
            return
          }
          const error = result.ok ? result.publication?.error : result.message
          setPublicationRetry({ error, run: publicationRetry.run })
          store.showNotice('error', error ?? t('publication.pending'))
        }) }} />}
      <div className={css.cards}>
        {visibleModules.length === 0
          ? <p className={styles.readOnly} role="status">{t('moduleSwitcher.empty')}</p>
          : visibleModules.map(renderCard)}
      </div>
      </div>}
      {importOpen && <ImportDialog {...importHandlers} targets={modules} onUse={props.onBrowse}
        onClose={() => setImportOpen(false)} />}
      {exportTarget && <ModuleExportDialog t={t} module={exportTarget} writeBack={exportTarget.writeBack} onClose={() => setExportTarget(undefined)} />}
      {capabilityTarget && <CapabilityDialog key={capabilityTarget} moduleId={capabilityTarget} t={t} store={store}
        enabled={modules.some(module => module.id === capabilityTarget && module.enabled)}
        editable={modules.some(module => module.id === capabilityTarget && module.user && module.facts?.editable)}
        onClose={() => setCapabilityTarget(undefined)} />}
      {deleteTarget && <ConfirmDialog title={t('card.deleteTitle', { name: deleteTarget.name || deleteTarget.id })}
        description={t('moduleSwitcher.delete.description', { name: deleteTarget.name || deleteTarget.id })}
        confirmLabel={t('moduleSwitcher.delete.confirm')} cancelLabel={t('common.cancel')}
        onConfirm={() => deleteModule(deleteTarget.id)} onCancel={() => setConfirmingDelete(undefined)} />}
      {pickerOpen && (
        <DialogSurface title={t('moduleSwitcher.new')} closeLabel={t('moduleSwitcher.dialog.close')} onClose={() => { if (!creatingRef.current) setPickerOpen(false) }}>
          <button type="button" className={styles.templateModalItem} disabled={creating} onClick={() => void createBlankModule()}>
            <strong>{t('moduleSwitcher.custom.title')}</strong>
            <small>{t('moduleSwitcher.custom.detail')}</small>
          </button>
          {templates.length > 0
            ? <h3 className={styles.builtinHeading}>{t('moduleSwitcher.dialog.builtins')}</h3>
            : <p className={styles.configFieldHint}>{t('moduleSwitcher.dialog.noTemplates')}</p>}
          {templates.map((template) => (
            <HintTooltip key={template.id} label={t('moduleSwitcher.template.hint', { id: template.id })}>
              <button type="button" className={styles.templateModalItem} disabled={creating} onClick={() => void cloneModule(template.id)}>
                <strong>{template.name}</strong>
                <small>{template.id}</small>
              </button>
            </HintTooltip>
          ))}
        </DialogSurface>
      )}
    </>
  )

  function renderCard(module: ModuleSummary): ReactNode {
    const expanded = expandedModule === module.id
    const capabilities = expanded && module.facts?.effectiveModules?.filter(id => id !== 'rule-engine' && !OFFICIAL_RECIPE_ROWS.includes(id))
    const draft = expanded ? store.editorDrafts.rules.get(module.id) : undefined
    const rules = draft?.loaded ? draft.entries.filter(entry => !entry.deleted) : undefined
    const name = module.name || module.id
    const enabled = module.enabled === true
    const memory = module.facts?.effectiveModules?.includes('module-data')
    const current = props.scope === `module:${module.id}`
    const blocked = isBlocked(module)
    const renameDisabled = !editable(module)
    const editing = !renameDisabled && nameTarget === module.id
    return (
      <article key={module.id} className={css.card} data-active={current || undefined}>
        <div className={css.row}>
          <Button icon ref={editing ? renameDisclosure : undefined} aria-label={t('moduleSwitcher.moreAria', { name })} aria-expanded={expanded} data-action-hint=""
            onClick={() => setExpandedModule(expanded ? undefined : module.id)}>
            <IconChevronDownOutlineRegular />
          </Button>
          {editing && <ModuleNameEditor module={module} actions={store.moduleActions} t={t}
            onClose={restoreFocus => {
              setNameTarget(current => current === nameTarget ? undefined : current)
              if (restoreFocus) (renameTrigger.current ?? renameDisclosure.current)?.focus({ preventScroll: true })
            }}
            onFailure={message => store.showNotice('error', message)}
            onSaved={result => report(result, t('moduleSwitcher.name.saved'), '', () => store.moduleActions.retryName(module.id))} />}
          <button hidden={editing} className={css.name} type="button" data-module-browse={module.id}
            data-overflow-hint={name === module.id ? name : `${name} · ${module.id}`} aria-current={current || undefined} aria-disabled={blocked || undefined}
            onClick={event => blocked ? event.preventDefault() : props.onBrowse(module.id)}>
            <span data-hint-text>{name}</span>
          </button>
          <div className={css.switchLabel}>
            <Switch checked={enabled} disabled={(!enabled && blocked) || enableState.busy || enableState.refreshFailed}
              label={t('rules.moduleSwitchLabel', { name })} hint={!enabled && memory ? t('knowledge.shared') : undefined}
              onChange={next => void setModuleEnabled(module.id, next)} />
          </div>
        </div>
        {blocked && <p className={css.warning}>{module.broken ?? t('moduleSwitcher.card.blocked.hint')}</p>}
        {enabled && module.modelRuleOverrides && Object.entries(module.modelRuleOverrides).map(([id, overridden]) =>
          <ModelRuleWarning key={id} store={store} t={t} moduleId={module.id} id={id} overridden={overridden} />)}
        {expanded && <div className={`${css.details} ${styles.disclosureBody}`}>
          {module.description && <p className={css.description}>{module.description}</p>}
          {capabilities && capabilities.length > 0 && <p className={css.description}>{t('moduleSwitcher.capabilities', { ids: capabilities.map(id => capabilityLabel(id, t)).join(' · ') })}</p>}
          {(rules || !!module.resourceRefCount) && <p className={css.count}>{[
            rules && t('rules.moduleRuleCount', { count: rules.length }),
            module.resourceRefCount && t('refs.count', { count: module.resourceRefCount }),
          ].filter(Boolean).join(' · ')}</p>}
          {rules !== undefined && rules.length > 0 && <ul className={css.rules}>{rules.slice(0, 3).map(entry =>
            <li key={entry.key}><button type="button" aria-disabled={blocked || undefined} data-overflow-hint=""
              onClick={event => blocked ? event.preventDefault() : props.onBrowse(module.id, entry.key)}>
              <span data-hint-text>{entry.value.name || entry.value.id}</span>
              <IconChevronDownOutlineRegular />
            </button></li>)}</ul>}
          <div className={css.toolbar}>
            <Button icon ref={editing ? renameTrigger : undefined} data-action-hint="" aria-label={t('moduleSwitcher.name.edit')} aria-disabled={renameDisabled || editing}
              onClick={renameDisabled || editing ? undefined : () => setNameTarget(module.id)}>
              <IconEditOutlineRegular />
            </Button>
            {!blocked && module.declares?.some(key => key === 'modules' || key === 'capabilities' || key === 'resourceRefs') &&
              <Button icon data-action-hint="" aria-label={t('capability.edit')} aria-haspopup="dialog" onClick={() => setCapabilityTarget(module.id)}>
                <IconSettingsOutlineRegular />
              </Button>}
            {editable(module) && <Button icon data-action-hint="" aria-label={t('refs.manage')} aria-haspopup="dialog"
              onClick={() => props.onManageRefs(module.id)}><IconTreeOutlineRegular /></Button>}
            <Button icon data-action-hint="" aria-label={t('assetExport.writeBackOnly')}
              onClick={() => setExportTarget({ id: module.id, name, writeBack: 'only' })}>
              <IconWriteBackOutlineRegular />
            </Button>
            <Button icon data-action-hint={t('moduleSwitcher.export')}
              aria-label={t('moduleSwitcher.export.aria', { name })}
              onClick={() => setExportTarget({ id: module.id, name, writeBack: 'export' })}>
              <IconDownloadOutlineRegular />
            </Button>
            <Button icon data-action-hint={t('moduleSwitcher.duplicate.label')}
              aria-label={t('moduleSwitcher.duplicate.aria', { name })}
              onClick={() => void duplicateModule(module.id)}>
              <IconCopyOutlineRegular />
            </Button>
            <Button icon data-action-hint={t('moduleSwitcher.open.label')}
              aria-label={t('moduleSwitcher.open.aria', { name })}
              onClick={() => void openLocation(module.id)}>
              <IconFolderOpenOutlineRegular />
            </Button>
            <Button icon data-action-hint={t('moduleSwitcher.delete.hint')}
              data-danger aria-label={t('moduleSwitcher.delete.aria', { name })}
              onClick={() => setConfirmingDelete(module)}>
              <IconTrashOutlineRegular />
            </Button>
          </div>
        </div>}
      </article>
    )
  }
})

function isBlocked(module: ModuleSummary): boolean {
  return module.renderable === false || module.broken !== undefined
}

function editable(module: ModuleSummary): boolean {
  return !isBlocked(module) && module.user === true && module.facts?.editable === true
}
