import { useEffect, useSyncExternalStore, type ReactNode } from 'react'
import { Switch } from '../../ui/Switch.tsx'
import { IconTerminalOutlineRegular } from '../../ui/icons.tsx'
import { TextInput } from '../../ui/TextInput.tsx'
import { byLegacy } from '../../../shared/capabilities/catalog.ts'
import { ENGINE_PARAM_DEFINITIONS, validateEngineParamValues } from '../../../shared/capabilities/setting-definitions.ts'
import { SHARED_PARAM_KEYS, type SharedParamKey } from '../../data/prompt-tool-fields.ts'
import { engineGroupParamKeys } from '../../../shared/capabilities/module-configuration.ts'
import { moduleFactsOf, paramDraftKey } from '../../data/module-subject.ts'
import type { DraftsPort, ModuleFactsPort, ParamsPort } from '../../data/store-ports.ts'
import type { FieldDraft } from '../../data/workspace-drafts.ts'
import type { PromptToolLocaleKey, PromptToolTranslate } from '../../locales.ts'
import { MenuSelect } from '../../ui/MenuSelect.tsx'
import { TagInput } from '../../ui/TagInput.tsx'
import { HintTooltip } from '../../ui/HintTooltip.tsx'
import { PublicationNotice } from '../../ui/PublicationNotice.tsx'
import styles from '../../ui/controls.module.css'
import { useAutosave } from '../../data/use-autosave.ts'

type EngineParamStore = DraftsPort & ModuleFactsPort & ParamsPort

export function editorGroupSearchText(id: string, t: PromptToolTranslate): string {
  const keys = engineGroupParamKeys(id)
  return [id, ...keys.flatMap((key) => [key, t(`param.${key}`)])].join(' ')
}

const shortLabels: Partial<Record<SharedParamKey, PromptToolLocaleKey>> = {
  subagentModelProvider: 'triggers.label.provider',
  subagentModelName: 'param.modelName',
  instructionHint: 'param.pathHint',
  instructionHintPromoteOn: 'param.promotionTrigger',
  instructionHintIncludeSubagents: 'promotion.subagents',
  toolPresentationEnabled: 'modules.group.present-as',
  mainToolMode: 'page.features.label',
  subagentToolMode: 'page.subagent.label',
  gitBashEnabled: 'modules.group.tool-git-bash',
  gitBashExecutable: 'param.executable',
  gitBashTimeoutMs: 'param.timeoutMs',
  gitBashMaxOutputBytes: 'param.maxOutputBytes',
}

export function EngineParamFields({ store, moduleId, card, t, instanceId, audience }: { store: EngineParamStore; moduleId: string; card: string; t: PromptToolTranslate; instanceId?: string; audience?: 'main' | 'subagent' }): ReactNode {
  const keys = SHARED_PARAM_KEYS.filter((key) => ENGINE_PARAM_DEFINITIONS[key].card === card
    && (audience === undefined || ENGINE_PARAM_DEFINITIONS[key].audience === undefined || ENGINE_PARAM_DEFINITIONS[key].audience === audience))
  const primary = keys.find((key) => ENGINE_PARAM_DEFINITIONS[key].module?.key === 'enabled')
  const subagents = keys.find((key) => ENGINE_PARAM_DEFINITIONS[key].module?.key === 'includeSubagents')
  const paired = primary !== undefined && subagents !== undefined ? [primary, subagents] : []
  const renderField = (key: SharedParamKey): ReactNode => (
    <EngineParamField key={`${moduleId}:${key}`} store={store} moduleId={moduleId} param={key} t={t} instanceId={instanceId} />
  )
  return <>
    {paired.length > 0 && <fieldset data-param-pair={primary} aria-label={t(`param.${primary!}`)}>{paired.map(renderField)}</fieldset>}
    {keys.filter((key) => !paired.includes(key)).map(renderField)}
    <PublicationNotice publication={store.publicationOf('module', moduleId)}
      onRetry={() => { void store.retryParamPublication('module', moduleId) }}
      pendingLabel={t('publication.pending')} retryLabel={t('publication.retry')} />
  </>
}

type EngineParamSubject =
  | { moduleId: string; global?: false }
  | { global: true; moduleId?: never }

export function EngineParamField({ store, param, t, instanceId, ...subject }: {
  store: EngineParamStore; param: SharedParamKey; t: PromptToolTranslate; instanceId?: string
} & EngineParamSubject): ReactNode {
  const moduleId = subject.global === true ? undefined : subject.moduleId
  const isGlobal = subject.global === true
  const { openParams } = store
  useEffect(() => { if (isGlobal) return openParams() }, [isGlobal, openParams])
  const definition = ENGINE_PARAM_DEFINITIONS[param]
  const facts = isGlobal || moduleId === undefined ? undefined : moduleFactsOf(store.meta.modules, moduleId)
  const value = isGlobal ? store.globalParams[param] : store.moduleParamsOf(moduleId ?? '')[param]
  const disabled = !store.fields.modulesEnabled
    || (isGlobal ? store.globalParamsLoaded !== true : facts?.editable !== true)
  const draftKey = paramDraftKey(isGlobal ? 'global' : moduleId!, param)
  const getDraftRevision = store.getDraftRevision
  useSyncExternalStore(store.subscribe, getDraftRevision, getDraftRevision)
  const draft = store.editorDrafts.fields.get(draftKey)
  const draftText = draft?.text
  const error = draft !== undefined && draft.error.length > 0 ? draft.error : undefined
  const writeDraft = (next: FieldDraft | undefined): void => {
    if (next === undefined) store.editorDrafts.fields.delete(draftKey)
    else store.editorDrafts.fields.set(draftKey, next)
    store.publishDrafts()
  }
  const save = (): void => {
    const current = (isGlobal ? store.globalParams : store.moduleParamsOf(moduleId ?? ''))[param]
    const reason = validateEngineParamValues({ [param]: current })[0]?.message
    if (reason !== undefined) { writeDraft({ source: String(current ?? ''), text: String(current ?? ''), error: reason }); return }
    if (definition.kind === 'string-list' && error !== undefined) writeDraft(undefined)
    void (isGlobal ? store.persistGlobalParams() : store.persistParamOverrides(moduleId ?? ''))
  }
  const patch = (next: unknown): void => {
    if (isGlobal) store.setGlobalParam(param, next)
    else store.setModuleParam(moduleId ?? '', param, next)
  }
  const commitNumber = (): void => {
    if (definition.kind !== 'number') return
    const text = store.editorDrafts.fields.get(draftKey)?.text
    if (text === undefined || disabled) return
    const next = text.trim() === '' ? definition.defaultValue : Number(text)
    const reason = typeof next === 'number' ? definition.check(next) : undefined
    if (reason !== undefined) {
      writeDraft({ source: String(value ?? ''), text, error: reason })
      return
    }
    patch(next)
    writeDraft(undefined)
    save()
  }
  const composition = useAutosave(draftKey, () => {
    if (disabled) return
    if (definition.kind === 'number') commitNumber()
    else if (definition.kind !== 'boolean') save()
  })
  const id = instanceId === undefined ? `pt-param-${param}` : `pt-param-${instanceId}-${param}`
  const label = t(`param.${param}`)
  const bash = definition.card === 'tool-git-bash'
  const shortLabel = shortLabels[param]
  const hint = param === 'instructionHint' ? t('param.instructionHint.hint') : t('param.hint', { param, label })
  const optionLabels: Record<string, string> = {
    either: t('param.option.either'),
    'tool-call': t('param.option.tool-call'),
    'assistant-message': t('param.option.assistant-message'),
    native: t('param.option.native'),
    ptc: t('param.option.ptc'),
  }
  const menuField = definition.kind === 'string' && definition.options !== undefined
  if (definition.kind === 'string-list') {
    const kinds = definition.options?.join(', ')
    return <div data-param-key={param} data-param-kind={definition.kind} data-control="list">
      <TagInput id={id} label={label} inlineLabel={t('param.approval')} hintMode="tooltip" hint={kinds ? t('param.kindHint', { kinds }) : hint}
        placeholder={t('param.addKind')} removeLabel={tag => t('param.removeKind', { tag })}
        error={error && kinds ? t('param.invalidKind', { kinds }) : error}
        value={String(value ?? '')} disabled={disabled}
        onChange={patch} onCommit={save} />
    </div>
  }
  let control: ReactNode
  if (definition.kind === 'string' && definition.options !== undefined) {
    control = <MenuSelect compact ariaLabel={label} value={String(value ?? '')} disabled={disabled}
      options={[{ value: '', label: t('param.inheritPresetDefault') }, ...definition.options.map((item) => ({ value: item, label: optionLabels[item] ?? item }))]}
      onChange={(next) => { patch(next); save() }} />
  } else if (definition.kind === 'boolean') {
    control = <Switch className={styles.configEnable} checked={value === true} disabled={disabled} label={label}
      onChange={(next) => { patch(next); save() }} />
  } else if (definition.kind === 'number') {
    control = <TextInput id={id} inputMode={bash ? 'numeric' : 'decimal'} aria-label={label}
      placeholder={bash ? t('param.defaultValue') : undefined}
      aria-invalid={error !== undefined} aria-describedby={error === undefined ? undefined : `${id}-error`}
      value={draftText ?? String(value ?? '')} readOnly={disabled}
      onFocus={composition.onFocus}
      onCompositionStart={composition.onCompositionStart} onCompositionEnd={composition.onCompositionEnd}
      onChange={(event) => { writeDraft({ source: String(value ?? ''), text: event.target.value, error: '' }) }}
      onBlur={composition.onBlur} />
  } else if (param === 'gitBashExecutable') {
    control = <TextInput id={id} aria-label={label} placeholder={t('param.autoDetect')} spellCheck={false} readOnly={disabled} value={String(value ?? '')}
      onFocus={composition.onFocus} onBlur={composition.onBlur}
      onCompositionStart={composition.onCompositionStart} onCompositionEnd={composition.onCompositionEnd}
      onChange={event => patch(event.target.value)} />
  } else {
    control = <textarea id={id} className={styles.configTextarea} rows={2} aria-label={label} value={String(value ?? '')}
      onFocus={composition.onFocus} onBlur={composition.onBlur}
      onCompositionStart={composition.onCompositionStart} onCompositionEnd={composition.onCompositionEnd}
      readOnly={disabled} onChange={(event) => patch(event.target.value)} />
  }
  const caption = shortLabel === undefined ? label : t(shortLabel)
  if (param === 'gitBashEnabled' || param === 'toolPresentationEnabled') {
    return <div data-param-key={param} data-param-kind={definition.kind} data-control="switch">
      <h4 tabIndex={0} data-action-hint={byLegacy.get(definition.card)?.use}>{bash && <IconTerminalOutlineRegular />}{caption}</h4>
      <span>{t(value === true ? 'customTools.enabled' : 'customTools.disabled')}</span>
      {control}
    </div>
  }
  return <div className={styles.settingRowStack} data-param-key={param} data-param-kind={definition.kind}
    data-control={menuField ? 'select' : definition.kind === 'boolean' ? 'switch' : definition.kind === 'number' ? 'number' : 'text'}>
    {bash ? <label htmlFor={id}>{caption}</label> : <HintTooltip label={hint}><span className={styles.settingCopy}>{caption}</span></HintTooltip>}
    {control}
    {bash && definition.kind === 'number' && <span aria-hidden="true">{t(param === 'gitBashTimeoutMs' ? 'param.milliseconds' : 'param.bytes')}</span>}
    {error !== undefined && <small id={`${id}-error`} role="alert">{bash && definition.kind === 'number' ? t('param.positiveInteger') : error}</small>}
    {isGlobal && <PublicationNotice publication={store.publicationOf('global')}
      onRetry={() => { void store.retryParamPublication('global') }}
      pendingLabel={t('publication.pending')} retryLabel={t('publication.retry')} />}
  </div>
}
