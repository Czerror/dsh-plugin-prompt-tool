import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type MutableRefObject, type ReactNode } from 'react'
import { AutoSaveSelection } from '../../ui/AutoSaveSelection.ts'
import { assertRuleId } from '../../../engine/compile/rule-definition.ts'
import type { RuleDefinition } from '../../../shared/rules.ts'
import { isReservedRuleFileName } from '../../../shared/rules.ts'
import type { RuleDiagnosticsSession } from '../../data/rule-diagnostics-session.ts'
import type { RuleEditor, RuleEntry, RulesDraft } from '../../data/rule-drafts.ts'
import type { RuleCanvasBrowse } from '../../data/rule-canvas-browse.ts'
import { hasRuleFields, rulesDirty } from '../../data/rule-drafts.ts'
import { useAutosave } from '../../data/use-autosave.ts'
import type { EngineMeta } from '../../prompt-tool-types.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { FormField } from '../../ui/FormField.tsx'
import { HintTooltip } from '../../ui/HintTooltip.tsx'
import { TextInput } from '../../ui/TextInput.tsx'
import { Switch } from '../../ui/Switch.tsx'
import { Button } from '../../ui/Button.tsx'
import {
  IconTreeOutlineRegular, IconCloseFillRegular, IconCopyOutlineRegular, IconDefinitionOutlineRegular,
  IconCheckOutlineRegular, IconPublishOutlineRegular, IconRefreshOutlineRegular, IconSaveOutlineRegular, IconSearchOutlineRegular,
  IconSettingsOutlineRegular, IconTrashOutlineRegular, IconUndoOutlineRegular,
} from '../../ui/icons.tsx'
import { MenuSelect } from '../../ui/MenuSelect.tsx'
import { ConfirmDialog } from '../../ui/ConfirmDialog.tsx'
import { LAYER_LABEL_KEYS, translateLabel } from './prompt-config-policy.ts'
import { TriggerJsonField, asTriggerRecord } from './RuleJsonField.tsx'
import { RuleStepsPanel } from './RuleSteps.tsx'
import { ruleFeedback } from './rule-feedback.ts'
import type { CanvasInstructionFile } from './RuleCanvas.tsx'
import type { useRuleCreate } from './useTemplatePicker.tsx'
import { conditionalActions, countConditions, countNodes, isValidNode, nodeList } from './rule-steps.ts'
import ui from '../../ui/controls.module.css'
import css from './rules.module.css'

export function RuleRetryActions({ t, draft, editor, feedback, onRetry }: {
  t: PromptToolTranslate
  draft: RulesDraft
  editor: RuleEditor
  feedback: ReturnType<typeof ruleFeedback>
  onRetry: (activationTarget?: string) => void
}): ReactNode {
  const { action, activationTarget, retrySavedVersion } = feedback
  if (!action) return null
  const Icon = draft.pending ? IconSearchOutlineRegular
    : activationTarget ? IconCheckOutlineRegular
      : editor.retryKind === 'publish' ? IconPublishOutlineRegular
        : editor.retryKind === 'save' ? IconSaveOutlineRegular : IconRefreshOutlineRegular
  return <>
    <Button icon={!activationTarget} data-action-hint={activationTarget ? undefined : ''} disabled={draft.busy !== undefined}
      aria-label={action} onClick={() => onRetry(activationTarget)}><Icon />{activationTarget && action}</Button>
    {retrySavedVersion && <Button icon aria-label={t('publication.retry')} data-action-hint="" disabled={draft.busy !== undefined}
      onClick={() => { void editor.retryPublication() }}><IconPublishOutlineRegular /></Button>}
  </>
}

export function RuleCard(props: {
  t: PromptToolTranslate; entry: RuleEntry; draft: RulesDraft; editor: RuleEditor; meta: EngineMeta
  disabled?: boolean; onDuplicate: () => void
  creation?: ReturnType<typeof useRuleCreate>['creation']
  moduleId: string
  moduleName: string
  sameNameInModule: boolean
  sameNameAcrossModules: boolean
  moduleEnabled: boolean
  diagnostics: RuleDiagnosticsSession
  sessionId?: string
  leaveSave?: MutableRefObject<(() => void) | undefined>
  canvasBrowse: RuleCanvasBrowse
  libraryOpen: boolean
  libraryId: string
  onCloseLibrary: () => void
  onCanvasInteract: () => void
  instructionFiles: readonly CanvasInstructionFile[]
  activeInstructionId?: string
  hideNodeInspector?: boolean
  onSelectInstruction: (id: string) => void
  onCloseInstruction: () => void
  dismissDrawer: MutableRefObject<(() => void) | undefined>
  diagnosticActionId?: string
  diagnosticFocusToken?: object
  onActivate?: () => void
  onRetry: (activationTarget?: string) => void
  renderSettings?: (rule: RuleDefinition, moduleId: string) => ReactNode
}): ReactNode {
  const { t, entry, editor, draft, moduleName, moduleEnabled, creation } = props, rule = entry.value
  const ruleName = rule.name || rule.id
  const qualifier = [props.sameNameAcrossModules && moduleName, props.sameNameInModule && rule.id].filter(Boolean).join(' · ')
  const idKey = entry.key + ':id'
  const idDraft = draft.fields.get(idKey)
  const idField = useRef<HTMLInputElement>(null)
  const idIssue = (id: string) => {
    if (!id.trim()) return t('rules.idRequired')
    try { assertRuleId(id) } catch (error) {
      if (!(error instanceof TypeError)) throw error
      return t('rules.idInvalid')
    }
    if (isReservedRuleFileName(id)) return t('rules.idReserved')
    const folded = id.toLowerCase()
    if (draft.entries.some(other => !other.deleted && other.key !== entry.key && other.value.id.toLowerCase() === folded)) return t('rules.idTaken')
  }
  const panelId = useId()
  const [confirming, setConfirming] = useState(false)
  const [confirmEnable, setConfirmEnable] = useState(false)
  const [discarding, setDiscarding] = useState(false)
  const [drawer, setDrawer] = useState<'properties' | 'definition' | 'identity' | undefined>()
  const [drawerExpanded, setDrawerExpanded] = useState(false)
  const surface = useRef<HTMLElement>(null)
  const drawerTrigger = useRef<HTMLElement>(undefined)
  const openDrawer = (next: NonNullable<typeof drawer>, trigger: HTMLButtonElement): void => {
    props.onCloseInstruction()
    drawerTrigger.current = trigger
    setDrawerExpanded(false)
    setDrawer(drawer === next ? undefined : next)
  }
  const closeDrawer = (restoreFocus: boolean): void => {
    if (drawer === undefined) return
    setDrawer(undefined)
    if (restoreFocus) drawerTrigger.current?.focus({ preventScroll: true })
  }
  useLayoutEffect(() => {
    const element = surface.current, header = element?.querySelector('header')
    if (!element || !header) return
    const container = element.closest<HTMLElement>('[data-canvas-workspace]')
    const measure = () => container?.style.setProperty('--pt-canvas-top', `${(header as HTMLElement).offsetTop + header.getBoundingClientRect().height + 16}px`)
    const observer = new ResizeObserver(measure)
    observer.observe(header); observer.observe(element); measure()
    return () => { observer.disconnect(); container?.style.removeProperty('--pt-canvas-top') }
  }, [])
  useLayoutEffect(() => {
    if (!drawer) return
    const panel = surface.current?.querySelector<HTMLElement>('[data-rule-drawer]')
    if (idField.current?.hasAttribute('aria-invalid')) idField.current.focus()
    else panel?.querySelector('button')?.focus()
    const canvas = surface.current?.querySelector<HTMLElement>('[data-config-panel="rule"]')
    if (!panel || !canvas || drawer === 'identity') return
    const node = canvas.querySelector<HTMLElement>('[data-rule-node]')
    const dock = canvas.querySelector<HTMLElement>('[data-canvas-obstacle="bottom"]')
    if (!node || !dock) return
    const width = node.offsetWidth, height = node.offsetHeight
    const sync = () => {
      canvas.inert = canvas.clientWidth - panel.offsetWidth < width
        && dock.getBoundingClientRect().top - panel.getBoundingClientRect().bottom < height
    }
    const observer = new ResizeObserver(sync)
    observer.observe(canvas)
    observer.observe(panel)
    observer.observe(dock)
    sync()
    return () => { observer.disconnect(); canvas.inert = false }
  }, [drawer])
  useLayoutEffect(() => {
    if (!drawer) return
    const ref = props.dismissDrawer
    ref.current = () => setDrawer(undefined)
    return () => { ref.current = undefined }
  }, [drawer, props.dismissDrawer])
  const disabled = props.disabled === true
  const nodes = [...nodeList(rule.then), ...nodeList(rule.else)]
  const totals = countNodes(nodes)
  const conditional = rule.if !== undefined || totals.branches > 0 || rule.else !== undefined
  const { executionScope: scope = 'agent' } = rule
  const summary = totals.branches === 0
    ? t('rules.summary', { conditions: countConditions(rule.if), actions: totals.actions })
    : t('rules.summary.branches', { conditions: countConditions(rule.if), actions: totals.actions, branches: totals.branches })
  const replaceRule = (next: RuleDefinition): void => {
    if (disabled) return
    editor.patch(entry.key, next)
    props.diagnostics.invalidate()
  }
  const patch = (next: Partial<RuleDefinition>): void => replaceRule({ ...rule, ...next })
  const autosave = useAutosave(props.moduleId + ':' + entry.key, () => {
    if (!creation && !disabled && !unsupported && !hasRuleFields(draft, entry.key)) void editor.submitRule(entry.key)
  })
  useEffect(() => () => editor.setComposing(entry.key, false), [editor, entry.key])
  const save = (): void => { if (draft.loaded) autosave.flush() }
  useLayoutEffect(() => {
    if (!props.leaveSave) return
    props.leaveSave.current = save
    return () => { if (props.leaveSave) props.leaveSave.current = undefined }
  })
  const onDraft = (): void => { editor.changed(); if (hasRuleFields(draft, entry.key)) props.diagnostics.invalidate() }
  const { ruleEditor } = props.meta
  const fieldContext = { t, fields: draft.fields, disabled, engineMeta: props.meta, onDraft }
  const targets = new Set<string>()
  let scopeMismatch = scope === 'process' && conditional
  const collectTargets = (values: readonly unknown[]): void => { for (const value of values) {
    if (value === null || typeof value !== 'object') continue
    const node = value as Record<string, unknown>
    if (node.kind === 'subagent-params') targets.add('subagent:params')
    if (node.kind === 'host-control') {
      const control = ruleEditor.hostControls?.find(item => item.capability === node.capability)
      if (control?.scope !== scope) scopeMismatch = true
      else targets.add(control.channel)
    } else if (scope === 'process') scopeMismatch = true
    if (node.kind === 'assembly') {
      const target = asTriggerRecord(node.target)
      if (Array.isArray(target.toolDescriptions) && target.toolDescriptions.length > 0) targets.add('tool:descriptions')
      if (Array.isArray(target.skillDescriptions) && target.skillDescriptions.length > 0) targets.add('skill:descriptions')
    }
    if (node.kind === 'tool-result' && node.action === 'edit-text' && Array.isArray(node.edits) && node.edits.length > 0) targets.add('tool:results')
    if (node.kind === 'persona' && (node.stripDefaultIdentity === 'preset' || node.stripDefaultIdentity === 'harness')) targets.add(`persona:identity:${node.stripDefaultIdentity}`)
    collectTargets(nodeList(node.then)); collectTargets(nodeList(node.else))
  } }
  collectTargets(nodes)
  const unsupported = scopeMismatch || conditionalActions(nodes, rule.if !== undefined)
    .some(action => ruleEditor.actions.find(item => item.kind === action.kind)?.supportsWhen === false)
  const dirty = rulesDirty(draft, entry.key)
  const { diagnostics, sessionId } = props
  const getRecords = () => {
    const snapshot = diagnostics.getSnapshot()
    return snapshot.status === 'ready' && (scope === 'process' || sessionId !== undefined && snapshot.sessionId === sessionId)
      ? snapshot.records : undefined
  }
  const records = useSyncExternalStore(diagnostics.subscribe, getRecords, getRecords)
  const contentRevision = draft.revisions?.rules[rule.id]
  const revision = `${contentRevision}:${draft.revisions?.settings}`
  const observed = !records || !targets.size || dirty || !draft.loaded || !moduleEnabled || rule.enabled === false || !contentRevision
    ? [] : records.filter(record => record.definitionRevision === revision && record.agentId === (scope === 'process' ? undefined : sessionId)
      && record.moduleId === props.moduleId && record.ruleId === rule.id && targets.has(record.channel))
  const effective = observed.filter(record => record.identityOutcome !== 'condition-miss')
  const availability = effective.some(record => record.identityOutcome !== 'matched') ? 'rules.identity.unavailable'
    : effective.length > 0 ? 'rules.identity.matched' : 'rules.identity.unverified'
  const reason = observed.filter(record => record.reason).map(record => record.reason).join(' · ')
  const processStatus = scope === 'process' && targets.size === 1 && availability === 'rules.identity.matched'
    ? targets.has('host:command-confine') ? 'rules.commandReady' : targets.has('host:ptc-disable-node-api') ? 'rules.processReady' : undefined
    : undefined
  const status = t(rule.enabled === false ? 'rules.identity.disabled' : 'rules.identity.enabled') + ' · ' + t(processStatus ?? availability)
  const feedback = ruleFeedback(draft, editor, t)
  const publicationError = feedback.publication ? draft.publicationError : undefined
  const ruleEnabled = rule.enabled !== false
  const fieldsPending = hasRuleFields(draft, entry.key)
  const target = creation?.targets.find(item => item.id === props.moduleId)
  const createDisabled = disabled || !target || unsupported || fieldsPending || !rule.then.length
  const compact = scopeMismatch || feedback.action || feedback.publication ? undefined
    : fieldsPending ? 'narrow' : 'always'
  const saveStatus = feedback.issue ?? (scopeMismatch ? t('rules.scopeMismatch')
    : draft.busy === 'save' && !feedback.publication ? t('rules.saving')
    : idDraft ? t('rules.dirtyShort') : fieldsPending ? t('rules.fieldsPending') : undefined)
  const saveText = saveStatus ?? (dirty ? t('rules.dirty') : feedback.publication ? undefined : t('rules.clean'))
  const saveLabel = saveStatus ?? t(dirty ? 'rules.dirtyShort' : 'rules.syncedShort')
  const drawerLabel = t(drawer === 'identity' ? 'rules.identityDetails' : drawer === 'properties' ? 'rules.ruleSettings' : 'rules.definition')
  const definitionKey = entry.key + ':full'
  const drawerTitle = t(drawer === 'properties' ? 'rules.settingsTitle' : 'rules.definitionTitle', { name: ruleName })
  const resizeLabel = drawer === 'properties'
    ? t(drawerExpanded ? 'rules.restoreSettings' : 'rules.expandSettings')
    : t(drawerExpanded ? 'rules.restoreDefinition' : 'rules.expandDefinition')
  const drawerStatus = draft.fields.get(definitionKey)?.error ? t('rules.dirtyShort')
    : !saveText && feedback.publication ? feedback.publication : saveLabel
  const renderDrawer = (content: ReactNode): ReactNode =>
    <aside data-rule-drawer={drawer} data-expanded={drawerExpanded || undefined}
      data-canvas-obstacle="right" className={`${css.definitionDrawer} ${ui.configForm}`} aria-label={drawerLabel}
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return
        event.stopPropagation()
        event.preventDefault()
        closeDrawer(true)
      }}>
      <div className={css.drawerHeading} data-hint-side>
        {drawer !== 'identity' ? <>
          <h3 tabIndex={0} data-overflow-hint="">{drawerTitle}</h3>
          <Button icon title={resizeLabel} aria-label={resizeLabel} aria-expanded={drawerExpanded} onClick={() => setDrawerExpanded(!drawerExpanded)}>
            <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d={drawerExpanded ? 'M14 2 9.5 6.5m0-4v4h4M2 14l4.5-4.5m-4 0h4v4' : 'M9.5 6.5 14 2m-4 0h4v4M6.5 9.5 2 14m0-4v4h4'} />
            </svg>
          </Button>
        </> : <h3>{drawerLabel}</h3>}
        <Button icon aria-label={t('rules.closePanel', { name: drawerLabel })} onClick={() => closeDrawer(true)}><IconCloseFillRegular /></Button>
      </div>
      {drawer !== 'identity' && <div className={css.drawerMeta} data-hint-side>
        <span>{drawer === 'definition' ? 'JSON' : t(rule.enabled === false ? 'rules.moduleDisabled' : 'moduleSwitcher.enabled')}</span>
        <span tabIndex={0} data-overflow-hint="">{moduleName}</span>
        <span tabIndex={0} data-overflow-hint="">{drawerStatus}</span>
      </div>}
      {content}
    </aside>
  const renderOverview = drawer === 'identity' ? (outline: ReactNode) => renderDrawer(
    <div className={css.overviewBody}>
      <div className={css.overviewIdentity}>
        <strong>{ruleName}</strong>
        {moduleName !== props.moduleId && <span>{moduleName}</span>}
        <code>{props.moduleId} / {rule.id}</code>
      </div>
      <dl className={css.identityDetails}>
        <dt>{t('rules.moduleParticipation')}</dt>
        <dd>{t(moduleEnabled ? 'rules.moduleIsEnabled' : 'rules.moduleIsDisabled')}</dd>
        <dt>{t('rules.ruleState')}</dt><dd>{t(rule.enabled === false ? 'rules.rowDisabled' : 'rules.rowEnabled')}</dd>
        <dt>{t('rules.saveStateLabel')}</dt><dd>{saveText ?? t('rules.clean')}
          {draft.retry === 'read' && draft.error && !draft.remote && draft.error !== publicationError && <div>{draft.error}</div>}
        </dd>
        <dt>{t('rules.publicationState')}</dt><dd>{feedback.publication ?? t(draft.activationPending ? 'rules.pendingWinner' : 'rules.noPendingPublication')}
          {publicationError && <div className={css.overviewError}>{publicationError}</div>}
        </dd>
      </dl>
      {outline}
    </div>
  ) : undefined
  return <AutoSaveSelection.Provider value={save}><section ref={surface} id={panelId} className={css.canvasSurface} aria-label={ruleName}
    data-rule-id={rule.id} data-rule-key={entry.key}
    onFocus={autosave.onFocus} onBlur={autosave.onBlur}
    onCompositionStart={() => { editor.setComposing(entry.key, true); autosave.onCompositionStart() }}
    onCompositionEnd={() => { editor.setComposing(entry.key, false); autosave.onCompositionEnd() }}
    >
    <header className={css.canvasTopbar} data-creating={creation && true} data-canvas-obstacle="top" data-hint-below>
      {creation ? <div className={css.createFields}>
        <TextInput data-new-rule-name="" aria-label={t('rules.name')} placeholder={t('rules.create.unnamed')}
          readOnly={disabled} value={rule.name ?? ''} onChange={event => patch({ name: event.target.value || undefined })} />
        <span>{t('rules.create.destination')}</span>
        <MenuSelect compact ariaLabel={t('rules.create.destination')} disabled={disabled} value={props.moduleId}
          options={creation.targets.map(({ id, name }) => ({ value: id, label: name || id, group: t('rules.create.destination') }))}
          onChange={creation.onModuleChange} />
      </div> : <div className={css.contextCluster} data-compact={compact}>
        <button type="button" className={css.canvasIdentity}
          data-action-hint={`${t('rules.structure')} · ${ruleName}\n${moduleName} · ${rule.id}`}
          aria-description={`${t('rules.structure')} · ${summary}`}
          aria-expanded={drawer === 'identity'} data-rule-drawer-trigger onClick={event => openDrawer('identity', event.currentTarget)}>
          <IconTreeOutlineRegular />
          <strong>{ruleName}</strong>
          {qualifier ? <span className={css.ruleQualifier}>{qualifier}</span> : moduleName !== ruleName && <span>{moduleName}</span>}
        </button>
        <div className={css.canvasStates}>
          <small className={css.moduleState} data-enabled={moduleEnabled}>{t(moduleEnabled ? 'rules.moduleIsEnabled' : 'rules.moduleIsDisabled')}</small>
          <div className={css.canvasFeedback}>
            <div className={css.canvasFeedbackText} role="status" aria-atomic="true">
              {idDraft?.error && !feedback.issue ? <button type="button" className={css.canvasSaveState}
                aria-label={t('rules.fixId')} data-rule-drawer-trigger data-action-hint="" onClick={event => {
                  if (idField.current) idField.current.focus()
                  else openDrawer('properties', event.currentTarget)
                }}>{saveLabel}</button> : saveText && <small className={css.canvasSaveState} data-clean={!saveStatus && !dirty || undefined}>{saveLabel}</small>}
              {feedback.publication && <small className={`${css.canvasSaveState} ${css.canvasPublicationState}`}>{feedback.publication}</small>}
              {publicationError && <small className={css.canvasPublicationError}>{publicationError}</small>}
            </div>
            <RuleRetryActions t={t} draft={draft} editor={editor} feedback={feedback} onRetry={props.onRetry} />
            {(draft.pending || draft.remote) && <Button icon data-danger aria-label={t('triggers.discard')} data-action-hint=""
              disabled={draft.busy !== undefined} onClick={() => setDiscarding(true)}><IconUndoOutlineRegular /></Button>}
          </div>
        </div>
      </div>}
      <div className={css.commandCluster}>
        {creation ? <>
          <Button disabled={disabled} onClick={creation.onCancel}>{t('common.cancel')}</Button>
          <Button variant="outline" disabled={createDisabled} onClick={() => creation.onSave(false)}>{t('rules.create.save')}</Button>
          <Button variant="primary" disabled={createDisabled || target?.ruleEngineDisabled} onClick={() => {
            if (target?.enabled === false) setConfirmEnable(true)
            else creation.onSave(true)
          }}>{t(creation.saving ? 'rules.saving' : 'rules.create.activate')}</Button>
        </> : <span className={css.headerActions} data-rule-header-actions>
          <HintTooltip label={t(ruleEnabled ? 'rules.switchOn' : 'rules.switchOff')}>
            <label className={css.ruleEnable}>
              <AutoSaveSelection.Provider value={undefined}><Switch label={t('rules.enableRuleLabel')} checked={ruleEnabled} disabled={disabled || fieldsPending} onChange={enabled => {
                patch({ enabled }); void editor.submitRule(entry.key, enabled ? { activateRuleId: rule.id } : {}).then(() => { if (enabled) props.onActivate?.() })
              }} /></AutoSaveSelection.Provider>
            </label>
          </HintTooltip>
        </span>}
        <Button icon className={css.compactCommand} aria-label={t('rules.ruleSettings')} data-action-hint=""
          aria-expanded={drawer === 'properties'} data-rule-drawer-trigger onClick={event => openDrawer('properties', event.currentTarget)}>
          <IconSettingsOutlineRegular />
        </Button>
        <Button icon className={css.compactCommand} aria-label={t('rules.definition')} data-action-hint=""
          aria-expanded={drawer === 'definition'} data-rule-drawer-trigger onClick={event => openDrawer('definition', event.currentTarget)}>
          <IconDefinitionOutlineRegular />
        </Button>
      </div>
      {target?.ruleEngineDisabled && <span role="status" className={css.createHint}>{t('rules.create.engineDisabled')}</span>}
      {creation && (creation.error || !target || scopeMismatch || fieldsPending) && <span role="alert" className={css.createError}>
        {creation.error ?? (!target ? t('rules.targetReadOnly') : scopeMismatch ? t('rules.scopeMismatch') : idDraft?.error ?? t('rules.fieldsPending'))}
      </span>}
    </header>
    <div className={css.body} data-rule-editor>
      {targets.size > 0 && (reason ? <HintTooltip label={reason}><p role="status" className={css.status} tabIndex={0} aria-label={status + ' · ' + reason}>{status}</p></HintTooltip> : <p role="status" className={css.status}>{status}</p>)}
      {drawer === 'properties' && renderDrawer(<>
        <div className={css.settingsBody}>
          <div className={css.headerFields}>
            <FormField label={t('rules.rename')} error={idDraft?.error}>
              <TextInput ref={idField} value={idDraft?.text ?? rule.id} spellCheck={false} readOnly={disabled} onChange={event => {
                const id = event.currentTarget.value
                const error = idIssue(id)
                if (error) {
                  draft.fields.set(idKey, { source: rule.id, text: id, error })
                  onDraft()
                  return
                }
                draft.fields.delete(idKey)
                patch({ id })
              }} />
            </FormField>
            <FormField label={t('rules.name')}><TextInput value={rule.name ?? ''} readOnly={disabled} onChange={event => patch({ name: event.target.value || undefined })} /></FormField>
          </div>
          <div className={css.headerFields}>
            <FormField label={t('rules.executionScope')} hint={conditional || scope === 'process' ? t('rules.processUnconditional') : undefined}><MenuSelect compact ariaLabel={t('rules.executionScope')} value={scope} disabled={disabled}
              options={[{ value: 'agent', label: t('rules.agentScope') }, { value: 'process', label: t('rules.processScope'), disabled: conditional }]}
              onChange={executionScope => patch({ executionScope: executionScope as RuleDefinition['executionScope'] })} /></FormField>
            <FormField label={t('rules.layer')}><MenuSelect compact className={css.control} ariaLabel={t('rules.layer')} value={rule.layer ?? ''} disabled={disabled}
              options={[{ value: '', label: t('rules.module') }, ...props.meta.layers.map(layer => ({ value: layer, label: translateLabel(t, LAYER_LABEL_KEYS, layer) }))]}
              onChange={layer => patch({ layer: layer === '' ? undefined : layer as RuleDefinition['layer'] })} /></FormField>
          </div>
          <div className={css.headerFields}>
            <div className={css.exclusiveRow}>
              <span>{t('rules.exclusive')}</span>
              <Switch label={t('rules.exclusive')} checked={rule.exclusive === true} disabled={disabled} onChange={exclusive => patch({ exclusive })} />
            </div>
            <FormField label={t('rules.group')} hint={t('rules.scopeHint')} hintMode="tooltip"><TextInput readOnly={disabled} value={rule.group ?? ''} onChange={event => patch({ group: event.target.value || undefined })} /></FormField>
            <FormField label={t('form.groupScope.label')}><MenuSelect compact ariaLabel={t('form.groupScope.label')} value={rule.groupScope ?? 'module'} disabled={disabled}
              options={[{ value: 'module', label: t('form.groupScope.module') }, { value: 'cross-module', label: t('form.groupScope.crossModule') }]}
              onChange={groupScope => patch({ groupScope: groupScope as RuleDefinition['groupScope'] })} /></FormField>
          </div>
          {props.renderSettings?.(rule, props.moduleId)}
        </div>
        {!creation && <div className={css.settingsActions}>
          <Button icon aria-label={t('rules.duplicate')} data-action-hint=""
            disabled={disabled || draft.busy !== undefined || hasRuleFields(draft, entry.key)} onClick={props.onDuplicate}><IconCopyOutlineRegular /></Button>
          <Button icon data-danger aria-label={t('rules.delete')} data-action-hint=""
            disabled={disabled || draft.busy !== undefined} onClick={() => setConfirming(true)}><IconTrashOutlineRegular /></Button>
        </div>}
      </>)}
      {drawer === 'definition' && renderDrawer(<TriggerJsonField {...fieldContext} fieldKey={definitionKey} label={t('triggers.advanced')}
        invalidMessage={t('rules.definitionJson')} shape="object" value={rule} onChange={value => {
        const candidate = asTriggerRecord(value)
        const error = (typeof candidate.id === 'string' ? idIssue(candidate.id) : t('rules.definitionId'))
          ?? (candidate.name !== undefined && typeof candidate.name !== 'string' ? t('rules.definitionName')
          : !Array.isArray(candidate.then) ? t('rules.definitionThen')
          : !candidate.then.every(isValidNode) ? t('rules.definitionNode', { branch: 'then' })
          : !nodeList(candidate.else).every(isValidNode) ? t('rules.definitionNode', { branch: 'else' }) : undefined)
        if (error) {
          const raw = draft.fields.get(definitionKey)
          if (raw) raw.error = error
          return
        }
        for (const key of draft.fields.keys()) if (key.startsWith(entry.key + ':') && key !== definitionKey) draft.fields.delete(key)
        replaceRule(candidate as unknown as RuleDefinition)
      }} />)}
      {unsupported && !scopeMismatch && <p role="alert" className={css.error}>{t('rules.unsupported')}</p>}
        <section data-config-panel="rule" aria-label={t('rules.stepsTab')} className={css.section}><RuleStepsPanel
          t={t} rule={rule} entries={draft.entries} sessionId={sessionId} moduleId={props.moduleId} meta={ruleEditor} engineMeta={props.meta} fields={draft.fields}
          libraryOpen={props.libraryOpen} libraryId={props.libraryId} onCloseLibrary={props.onCloseLibrary}
          instructionFiles={props.instructionFiles} activeInstructionId={props.activeInstructionId} hideNodeInspector={props.hideNodeInspector || drawer !== undefined} onSelectInstruction={props.onSelectInstruction}
          renderOverview={renderOverview} onCanvasInteract={() => { closeDrawer(false); props.onCanvasInteract() }}
          fieldKey={entry.key} canvasBrowse={props.canvasBrowse} startWithActions={!!creation}
          diagnosticActionId={props.diagnosticActionId} diagnosticFocusToken={props.diagnosticFocusToken} disabled={disabled} onDraft={onDraft}
          onChange={replaceRule} onMove={(path, index, offset) => autosave.commit(() => {
            if (!disabled && !unsupported) void editor.move(entry.key, path, index, offset, !creation)
          })} /></section>
    </div>
    {creation && confirmEnable && <ConfirmDialog title={t('rules.create.enableModule', { name: moduleName })} description={t('rules.create.enableModuleHint')}
      confirmLabel={t('rules.create.activate')} cancelLabel={t('common.cancel')} onCancel={() => setConfirmEnable(false)} onConfirm={() => creation.onSave(true)} />}
    {confirming && <ConfirmDialog title={t('rules.delete')} description={t('rules.deleteHint', { id: rule.id })} confirmLabel={t('rules.deleteButton')} cancelLabel={t('triggers.cancel')}
      onCancel={() => setConfirming(false)} onConfirm={() => { editor.remove(entry.key); props.diagnostics.invalidate(); void editor.submitRule(entry.key) }} />}
    {discarding && <ConfirmDialog title={t('triggers.discard')} description={t('triggers.discardHint')} confirmLabel={t('rules.discardButton')} cancelLabel={t('triggers.cancel')}
      onCancel={() => setDiscarding(false)} onConfirm={() => { editor.discard(); setDiscarding(false) }} />}
  </section></AutoSaveSelection.Provider>
}
