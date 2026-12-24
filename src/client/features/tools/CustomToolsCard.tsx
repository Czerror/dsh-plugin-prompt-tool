import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useAutosave } from '../../data/use-autosave.ts'
import { deepEqual } from '../../data/dirty-state.ts'
import { AutoSaveSelection } from '../../ui/AutoSaveSelection.ts'
import { Button } from '../../ui/Button.tsx'
import { ConfirmDialog } from '../../ui/ConfirmDialog.tsx'
import { IconAddOutlineRegular, IconRefreshOutlineRegular, IconTemplateOutlineRegular, IconToolsOutlineRegular } from '../../ui/icons.tsx'
import { bridgeCall } from '../../data/bridge-client.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import type { DraftsPort, ModuleFactsPort } from '../../data/store-ports.ts'
import { createToolsEditor, getToolsDraft, readCustomTools } from '../../data/tools-editor.ts'
import { asRecord, CustomToolEditor, type ToolDraft } from './CustomToolEditor.tsx'
import { PublicationNotice } from '../../ui/PublicationNotice.tsx'
import sharedCss from '../../ui/controls.module.css'
import featureCss from './tools.module.css'

const styles = { ...sharedCss, ...featureCss }

function useCustomToolsEditor(props: {
  t: PromptToolTranslate
  onNotice: (kind: 'ok' | 'error', message: string) => void
  disabled?: boolean
  moduleId: string
  store: DraftsPort & ModuleFactsPort
  visible: boolean
  onChooseTemplate?: (anchor: HTMLButtonElement) => void
  undeclared?: boolean
  onDeclared?: () => void
}): { content: ReactNode } {
  const { t, moduleId, visible } = props
  const { editorDrafts, subscribe, getDraftRevision, publishDrafts, mountEditor, sectionDeclared } = props.store
  const undeclared = props.undeclared === true
  const revision = () => getDraftRevision(moduleId)
  useSyncExternalStore(subscribe, revision, revision)
  const editor = getToolsDraft(editorDrafts, moduleId)
  const refresh = useCallback(() => publishDrafts(moduleId), [publishDrafts, moduleId])
  const { tools, selected: selectedIndex, saving, error: loadError, saveError, remote } = editor
  const [confirmReload, setConfirmReload] = useState(false)
  const [deletedCount, recordDeletion] = useState(0)
  const select = (index: number | undefined): void => { editor.selected = index; refresh() }
  const toolList = useRef<HTMLUListElement>(null)
  const createButton = useRef<HTMLButtonElement>(null)
  const saveTrigger = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (saving) return
    const trigger = saveTrigger.current
    saveTrigger.current = null
    if (trigger?.isConnected && document.activeElement === document.body) trigger.focus({ preventScroll: true })
  }, [saving])
  const loading = !editor.loaded
  const publication = { pending: editor.publicationPending === true, error: editor.publicationError }
  const disabled = props.disabled === true || loading || loadError.length > 0
  const active = useRef(true)
  const owner = useMemo(() => createToolsEditor(moduleId, editor, {
    reader: { load: () => readCustomTools(moduleId, !editor.replaced && !sectionDeclared(moduleId, 'customTools'), t) },
    request: (body) => bridgeCall(t, 'customTools', body, moduleId),
    isCurrent: () => active.current,
    changed: refresh,
    onDeclared: props.onDeclared,
  }), [editor, moduleId, sectionDeclared, props.onDeclared, refresh, t])
  useEffect(() => {
    active.current = true
    editor.refresh = refresh
    if (visible) void owner.load()
    const release = visible ? mountEditor(editor, () => { if (editor.loaded) void owner.load(true) }) : undefined
    return () => {
      active.current = false
      release?.()
      if (editor.refresh === refresh) editor.refresh = undefined
    }
  }, [editor, owner, refresh, mountEditor, visible])
  const updateTools = (next: ToolDraft[]): void => { if (!disabled) owner.mutate(next) }
  const save = (): void => {
    if (disabled || editor.saving || editor.remote !== undefined || deepEqual(editor.tools, editor.saved)) return
    if (editor.tools.some(tool => Object.keys(asRecord(tool.parameters)).some(key => key.trim() === ''))) return
    if ([...editor.fields.values()].some((field) => field.error || field.text !== field.source)) {
      props.onNotice('error', t('customTools.invalidDraft'))
      return
    }
    const trigger = document.activeElement
    saveTrigger.current = trigger instanceof HTMLElement && toolList.current?.parentElement?.contains(trigger) ? trigger : null
    void owner.save().then((customResult) => {
      if (!active.current || !customResult?.ok) return
      props.onNotice(editor.publicationPending ? 'error' : 'ok', editor.publicationError ?? (editor.publicationPending ? t('publication.pending') : t('customTools.saved', { count: editor.saved.length })))
    }).catch(() => {})
  }
  const autosave = useAutosave(moduleId, save)
  const focusSelection = (): void => {
    requestAnimationFrame(() => {
      const target = toolList.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]') ?? createButton.current
      target?.focus()
    })
  }
  const createTool = (): void => {
    if (saving) return
    if (disabled || !editor.loaded) {
      props.onNotice('error', t(props.disabled ? 'customTools.readonly' : editor.error ? 'customTools.loadFailed' : 'customTools.loading'))
      return
    }
    const tools = editor.tools
    let suffix = 1
    while (tools.some((tool) => tool.id === `tool-${suffix}` || (tool.name ?? tool.id) === (suffix === 1 ? 'my_tool' : `my_tool_${suffix}`))) suffix += 1
    updateTools([...tools, {
      id: `tool-${suffix}`,
      name: suffix === 1 ? 'my_tool' : `my_tool_${suffix}`,
      description: '',
      output: { schema: { type: 'object', additionalProperties: true } },
      execute: { kind: 'shell', command: '' },
    }])
    select(tools.length)
    focusSelection()
  }
  const tool = selectedIndex === undefined ? undefined : tools[selectedIndex]
  const moveTool = (index: number, destination: number): void => {
    updateTools(tools.map((item, at) => {
      if (at === index) return tools[destination]!
      if (at === destination) return tools[index]!
      return item
    }))
    select(destination)
    focusSelection()
  }
  return { content: (
    <AutoSaveSelection.Provider value={autosave.flush}><section className={styles.toolPanel} aria-label={t('customTools.aria')}
      onFocus={autosave.onFocus} onBlur={autosave.onBlur}
      onCompositionStart={autosave.onCompositionStart} onCompositionEnd={autosave.onCompositionEnd}>
      <div className={styles.customToolActions}>
        <h4><IconToolsOutlineRegular />{t('customTools.aria')}{!loading && !loadError && <span className={styles.toolCount}>{tools.length}</span>}</h4>
        <Button icon ref={createButton} disabled={disabled || saving} data-action-hint=""
          aria-label={t('main.newBlankTool')} onClick={createTool}>
          <IconAddOutlineRegular />
        </Button>
        {props.onChooseTemplate !== undefined && <Button icon disabled={disabled || saving}
          aria-haspopup="dialog" aria-label={t('main.addToolTemplate')} data-action-hint=""
          onClick={(event) => props.onChooseTemplate?.(event.currentTarget)}><IconTemplateOutlineRegular /></Button>}
      </div>
      {!props.disabled && !loading && !loadError && <p className={styles.toolHint}>
        {t(undeclared ? 'customTools.firstSave' : 'customTools.hint')}
      </p>}
      {props.disabled && <p className={styles.configFieldHint} role="status">{t('customTools.readonly')}</p>}
      {loading && !loadError && <p className={styles.configFieldHint} role="status">{t('customTools.loading')}</p>}
      {loadError && <p className={styles.configFieldError} role="alert">{loadError === 'customTools.loadFailed' ? t('customTools.loadFailed') : loadError} <Button icon
        aria-label={t('customTools.retry')} data-action-hint="" onClick={() => { void owner.load(true) }}><IconRefreshOutlineRegular /></Button></p>}
      {saveError && <p className={styles.configFieldError} role="alert">{saveError === 'customTools.saveFailed' || saveError === 'customTools.loadFailed' ? t(saveError) : saveError}</p>}
      {remote !== undefined && !saving && <>
        <p className={styles.configFieldError} role="alert">{t('capability.conflictHint')}
          {remote === null
            ? <Button icon aria-label={t('customTools.retry')} onClick={() => { void owner.load(true) }}><IconRefreshOutlineRegular /></Button>
            : <Button variant="outline" onClick={() => setConfirmReload(true)}>{t('capability.discard')}</Button>}
        </p>
        {remote && <details>
          <summary>{t('capability.disk')}</summary>
          <textarea readOnly className={styles.configTextarea} aria-label={t('capability.disk')} rows={6} value={JSON.stringify(remote.tools, null, 2)} />
        </details>}
        {remote && confirmReload && <ConfirmDialog title={t('card.reloadTitle', { name: t('customTools.aria') })}
          description={t('card.reloadDescription')} confirmLabel={t('capability.discard')} cancelLabel={t('common.cancel')}
          onCancel={() => setConfirmReload(false)} onConfirm={() => { owner.useRemote(); focusSelection() }} />}
      </>}
      <PublicationNotice publication={publication} pendingLabel={t('publication.pending')} retryLabel={t('publication.retry')}
        disabled={saving || remote !== undefined}
        onRetry={() => { void owner.retryPublication().then((result) => {
          if (!active.current) return
          if (result === undefined) return
          if (!result.ok) { props.onNotice('error', result.message ?? t('customTools.saveFailed')); return }
          props.onNotice(editor.publicationPending ? 'error' : 'ok', editor.publicationError ?? (editor.publicationPending ? t('publication.pending') : t('publication.done')))
        }).catch(() => { if (active.current) props.onNotice('error', t('customTools.saveFailed')) }) }} />
      {tools.length > 0 && <fieldset className={styles.customToolsFields} aria-label={t('customTools.fieldsAria')}>
        <ul ref={toolList} className={styles.customToolList}>
          {tools.map((item, index) => {
            const id = typeof item.id === 'string' ? item.id : `tool-${index + 1}`
            const name = typeof item.name === 'string' ? item.name : ''
            const kind = asRecord(item.execute).kind
            return <li key={index}>
              <Button className={styles.customToolChoice} data-overflow-hint="" data-enabled={item.enabled !== false}
                aria-pressed={index === selectedIndex} onClick={() => select(index)}>
                <span data-hint-text="">{name || id}{name && name !== id && <small> · {id}</small>}</span>
                <small>{typeof kind === 'string' ? kind : 'shell'}{item.enabled === false && ` · ${t('customTools.disabled')}`}</small>
              </Button>
            </li>
          })}
        </ul>
        {selectedIndex !== undefined && tool !== undefined && <CustomToolEditor
          key={`${selectedIndex}:${deletedCount}`}
          t={t}
          tool={tool}
          fieldDrafts={editor.fields}
          index={selectedIndex}
          disabled={disabled || saving}
          onPatch={(patch) => { if (!disabled) owner.applyPatch(selectedIndex, patch) }}
          onRemoveParameter={(parameters) => {
            if (disabled) return
            owner.applyPatch(selectedIndex, { parameters })
            autosave.flush()
          }}
          onMoveUp={() => moveTool(selectedIndex, selectedIndex - 1)}
          onMoveDown={() => moveTool(selectedIndex, selectedIndex + 1)}
          onDuplicate={() => updateTools([...tools.slice(0, selectedIndex + 1), {
            ...JSON.parse(JSON.stringify(tool)) as ToolDraft,
            id: `${String(tool.id ?? 'tool')}-copy`,
          }, ...tools.slice(selectedIndex + 1)])}
          onRemove={() => {
            const prefix = `${String(tool.id ?? selectedIndex)}:`
            for (const key of editor.fields.keys()) if (key.startsWith(prefix)) editor.fields.delete(key)
            updateTools(tools.filter((_, at) => at !== selectedIndex))
            select(tools.length === 1 ? undefined : Math.min(selectedIndex, tools.length - 2))
            recordDeletion((count) => count + 1)
            focusSelection()
            autosave.flush()
          }}
          canMoveUp={selectedIndex > 0}
          canMoveDown={selectedIndex < tools.length - 1}
        />}
      </fieldset>}
    </section></AutoSaveSelection.Provider>
  ) }
}

export function CustomToolsCard(props: Parameters<typeof useCustomToolsEditor>[0]): ReactNode {
  return useCustomToolsEditor(props).content
}
