import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useAutosave } from '../../data/use-autosave.ts'
import { deepEqual } from '../../data/dirty-state.ts'
import { AutoSaveSelection } from '../../ui/AutoSaveSelection.ts'
import { Button } from '../../ui/Button.tsx'
import { IconAddOutlineRegular, IconToolsOutlineRegular } from '../../ui/icons.tsx'
import { bridgeCall } from '../../data/bridge-client.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import type { ToolsEditorDraft, WorkspaceDrafts } from '../../data/workspace-drafts.ts'
import { createToolsEditor, createToolsEditorDraft, readCustomTools } from '../../data/tools-editor.ts'
import { asRecord, CustomToolEditor, type ToolDraft } from './CustomToolEditor.tsx'
import { PublicationNotice } from '../../ui/PublicationNotice.tsx'
import sharedCss from '../../ui/controls.module.css'
import featureCss from './tools.module.css'

const styles = { ...sharedCss, ...featureCss }

export function useCustomToolsEditor(props: {
  t: PromptToolTranslate
  onNotice: (kind: 'ok' | 'error', message: string) => void
  disabled?: boolean
  moduleId?: string
  drafts?: WorkspaceDrafts
  onChooseTemplate?: (anchor: HTMLButtonElement) => void
  undeclared?: boolean
  onDeclared?: () => void
}): { content: ReactNode } {
  const { t } = props
  const moduleId = props.moduleId
  const undeclared = props.undeclared === true
  const editor = useMemo((): ToolsEditorDraft => {
    if (moduleId === undefined) return createToolsEditorDraft()
    const retained = props.drafts?.tools.get(moduleId)
    if (retained !== undefined) return retained
    const next = createToolsEditorDraft()
    props.drafts?.tools.set(moduleId, next)
    return next
  }, [props.drafts, moduleId])
  const [tools, renderTools] = useState<ToolDraft[]>(editor.tools)
  const [selectedIndex, renderSelected] = useState(editor.selected)
  const [deletedCount, recordDeletion] = useState(0)
  const select = (index: number | undefined): void => { editor.selected = index; renderSelected(index) }
  const toolList = useRef<HTMLUListElement>(null)
  const createButton = useRef<HTMLButtonElement>(null)
  const [saving, setSaving] = useState(false)
  const [loading, setLoading] = useState(!editor.loaded)
  const [loadError, setLoadError] = useState(editor.error)
  const [saveError, setSaveError] = useState(editor.saveError)
  const [publication, setPublication] = useState({ pending: editor.publicationPending === true, error: editor.publicationError })
  const disabled = props.disabled === true || loading || loadError.length > 0
  const active = useRef(true)
  const refreshRef = useRef<() => void>(() => {})
  const owner = useMemo(() => createToolsEditor(moduleId ?? '', editor, {
    reader: { load: () => readCustomTools(moduleId ?? '', undeclared) },
    request: (body) => bridgeCall('customTools', body, moduleId ?? ''),
    isCurrent: () => active.current,
    changed: () => refreshRef.current(),
    onDeclared: props.onDeclared,
  }), [editor, moduleId, undeclared, props.onDeclared])
  const refresh = useCallback((): void => {
    renderTools(editor.tools)
    renderSelected(editor.selected)
    setSaving(editor.saving)
    setLoading(!editor.loaded)
    setLoadError(editor.error)
    setSaveError(editor.saveError)
    setPublication({ pending: editor.publicationPending === true, error: editor.publicationError })
  }, [editor])
  refreshRef.current = refresh
  useEffect(() => {
    active.current = true
    editor.refresh = refresh
    refresh()
    const cleanup = (): void => {
      active.current = false
      if (editor.refresh === refresh) editor.refresh = undefined
    }
    if (moduleId === undefined) return cleanup
    void owner.load()
    return cleanup
  }, [editor, owner, refresh, moduleId])
  const updateTools = (next: ToolDraft[]): void => { if (!disabled) owner.mutate(next) }
  const save = (): void => {
    if (moduleId === undefined || disabled || editor.saving || deepEqual(editor.tools, editor.saved)) return
    if (editor.tools.some(tool => Object.keys(asRecord(tool.parameters)).some(key => key.trim() === ''))) return
    if ([...editor.fields.values()].some((field) => field.error || field.text !== field.source)) {
      props.onNotice('error', t('customTools.invalidDraft'))
      return
    }
    void owner.save().then((customResult) => {
      if (!active.current || !customResult?.ok) return
      props.onNotice(editor.publicationPending ? 'error' : 'ok', editor.publicationError ?? (editor.publicationPending ? t('publication.pending') : t('customTools.saved', { count: editor.saved.length })))
    }).catch(() => {})
  }
  const autosave = useAutosave(moduleId ?? '', save)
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
        <Button ref={createButton} disabled={disabled || saving} data-action-hint=""
          aria-label={t('main.newBlankTool')} onClick={createTool}>
          <IconAddOutlineRegular />{t('main.newBlankToolButton')}
        </Button>
        {props.onChooseTemplate !== undefined && <Button variant="outline" disabled={disabled || saving}
          aria-haspopup="dialog" aria-label={t('main.addToolTemplate')} data-action-hint=""
          onClick={(event) => props.onChooseTemplate?.(event.currentTarget)}>{t('main.addToolTemplateButton')}</Button>}
      </div>
      {!props.disabled && !loading && !loadError && <p className={styles.toolHint}>
        {t(undeclared ? 'customTools.firstSave' : 'customTools.hint')}
      </p>}
      {props.disabled && <p className={styles.configFieldHint} role="status">{t('customTools.readonly')}</p>}
      {loading && !loadError && <p className={styles.configFieldHint} role="status">{t('customTools.loading')}</p>}
      {loadError && <p className={styles.configFieldError} role="alert">{loadError === 'customTools.loadFailed' ? t('customTools.loadFailed') : loadError} <Button variant="outline"
        aria-label={t('customTools.retry')} data-action-hint="" onClick={() => { void owner.load() }}>{t('customTools.retryButton')}</Button></p>}
      {saveError && <p className={styles.configFieldError} role="alert">{saveError === 'customTools.saveFailed' ? t('customTools.saveFailed') : saveError}</p>}
      <PublicationNotice publication={publication} pendingLabel={t('publication.pending')} retryLabel={t('publication.retry')}
        retryButtonLabel={t('publication.retryButton')}
        disabled={saving}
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
