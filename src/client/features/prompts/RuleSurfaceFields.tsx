import { useContext, useMemo, useRef, useState, type ReactNode } from 'react'
import type { RuleDefinition } from '../../../shared/rules.ts'
import type { PromptToolLocaleKey } from '../../locales.ts'
import { AutoSaveSelection } from '../../ui/AutoSaveSelection.ts'
import { Button } from '../../ui/Button.tsx'
import { ConfirmDialog } from '../../ui/ConfirmDialog.tsx'
import { FormField } from '../../ui/FormField.tsx'
import { HintTooltip } from '../../ui/HintTooltip.tsx'
import { IconAddOutlineRegular, IconChevronDownOutlineRegular, IconReplaceOutlineRegular, IconUnlockOutlineRegular } from '../../ui/icons.tsx'
import { MenuSelect } from '../../ui/MenuSelect.tsx'
import { Switch } from '../../ui/Switch.tsx'
import { TagInput } from '../../ui/TagInput.tsx'
import { TextInput } from '../../ui/TextInput.tsx'
import { RuleParameterFields, cleared, removeConditionDraft, type FieldContext } from './RuleFields.tsx'
import { TriggerJsonField, asTriggerRecord } from './RuleJsonField.tsx'
import { RemoveButton } from './RuleStepCard.tsx'
import { SystemSectionPicker } from './SystemSectionPicker.tsx'
import { ToolCatalog } from './ToolCatalog.tsx'
import { toolAllowRemoval } from './tool-visibility.ts'
import ui from '../../ui/controls.module.css'
import css from './rules.module.css'

type RecordValue = Record<string, unknown>
type SurfaceProps = FieldContext & { sessionId?: string; value: RecordValue; onChange: (value: RecordValue) => void }
const record = (value: unknown): value is RecordValue => value !== null && typeof value === 'object' && !Array.isArray(value)
const names = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')

function patched(value: RecordValue, patch: RecordValue): RecordValue {
  const next = { ...value, ...patch }
  for (const key of Object.keys(patch)) if (patch[key] === undefined) delete next[key]
  return next
}

function NameList(props: FieldContext & { toolList?: boolean; sections?: boolean; sessionId?: string; removeHint?: string; label: string; value: unknown; onChange: (value: unknown) => void }): ReactNode {
  if (props.value !== undefined && !names(props.value)) return <TriggerJsonField {...props} shape="array" />
  const { t, toolList, label } = props
  const value = props.value ?? []
  if (props.sections) return <SystemSectionPicker multiple t={t} sessionId={props.sessionId} disabled={props.disabled} label={label} value={value} onChange={props.onChange} />
  return <TagInput label={label} value={value} compactList={toolList} hint={props.removeHint} disabled={props.disabled}
    placeholder={t(toolList ? 'rules.surface.addTool' : 'rules.tokens.placeholder')}
    removeLabel={tag => t('rules.tokens.remove', { tag })} onChange={props.onChange} />
}

function Mode(props: { t: SurfaceProps['t']; label: string; value: string; options: [string, PromptToolLocaleKey][]; disabled?: boolean; onChange: (value: string) => void }): ReactNode {
  return <FormField label={props.label}><MenuSelect compact ariaLabel={props.label} value={props.value} disabled={props.disabled}
    options={props.options.map(([value, label]) => ({ value, label: props.t(label) }))} onChange={props.onChange} /></FormField>
}


function AddedEntries(props: SurfaceProps & { entryKey?: 'add' | 'replace' | 'append'; sections?: boolean; toolDescription?: boolean; skillDescription?: boolean }): ReactNode {
  const { t, value } = props
  const save = useContext(AutoSaveSelection)
  const key = props.entryKey ?? 'add'
  const label = props.sections ? t(`rules.section.${key}`) : t(key === 'replace' ? 'rules.surface.replaceEntries' : 'rules.surface.addEntries')
  const chooseSection = props.sections && key !== 'add'
  const entries = value[key]
  const prefix = `${props.fieldKey}:${key}`
  const set = (next: unknown): void => props.onChange({ ...value, [key]: next })
  if (entries !== undefined && (!Array.isArray(entries) || !entries.every(record))) return <TriggerJsonField {...props}
    label={label} fieldKey={prefix} value={entries} shape="array" onChange={set} />
  const rows: RecordValue[] = entries ?? []
  const textField = (index: number) => `${prefix}:${index}:text`
  const add = (name: string) => {
    if (chooseSection) props.fields.set(textField(rows.length), { source: '', text: '', error: t('rules.section.enterText') })
    set([...rows, { name, text: '', ...(props.toolDescription || props.skillDescription ? { match: '' } : {}) }])
  }
  const update = (index: number, patch: RecordValue) => set(rows.map((item, at) => at === index ? patched(item, patch) : item))
  return <div className={css.surfaceGroup}>
    {rows.map((entry, index) => <div key={index} className={css.surfaceEntry}>
      <div className={css.surfaceHeading}>
        {chooseSection ? <SystemSectionPicker t={t} sessionId={props.sessionId} disabled={props.disabled} label={label}
          value={String(entry.name ?? '')} onChange={name => update(index, { name })} />
          : <FormField label={t('rules.surface.entryName')}><TextInput aria-label={t('rules.surface.entryName')} readOnly={props.disabled}
            value={String(entry.name ?? '')} onChange={event => update(index, { name: event.target.value })} /></FormField>}
        <RemoveButton label={t('rules.surface.removeEntry', { index: index + 1 })} disabled={props.disabled}
          onClick={() => {
            removeConditionDraft(props.fields, prefix, index)
            set(rows.filter((_, at) => at !== index))
          }} /></div>
      {props.toolDescription && <FormField label={t('rules.surface.parameter')} hint={t('rules.surface.parameterHint')} hintMode="tooltip"><TextInput aria-label={t('rules.surface.parameter')} readOnly={props.disabled}
        value={String(entry.parameter ?? '')} onChange={event => update(index, { parameter: event.target.value || undefined })} /></FormField>}
      {key === 'append' && <div className={css.surfaceSwitchRow}><span>{t('rules.section.once')}</span>
        <Switch label={t('rules.section.once')} checked={entry.once !== false} disabled={props.disabled} onChange={once => update(index, { once })} /></div>}
      {key === 'replace' && <>
        {!props.toolDescription && !props.skillDescription && <div className={css.surfaceSwitchRow}><span>{t('rules.surface.matchEnabled')}</span><Switch label={t('rules.surface.matchEnabled')}
          checked={entry.match !== undefined} disabled={props.disabled}
          onChange={enabled => {
            if (!enabled) cleared(props.fields, `${prefix}:${index}:match`)
            update(index, { match: enabled ? '' : undefined })
          }} /></div>}
        {Array.isArray(entry.match) ? <TriggerJsonField {...props} fieldKey={`${prefix}:${index}:match`} label={t('rules.surface.entryMatch')} value={entry.match} shape="array"
          onChange={match => update(index, { match })} />
          : (props.toolDescription || props.skillDescription || entry.match !== undefined) && <FormField label={t('rules.surface.entryMatch')}><textarea className={ui.configTextarea} aria-label={t('rules.surface.entryMatch')} rows={3} readOnly={props.disabled}
          value={String(entry.match ?? '')} onChange={event => update(index, { match: event.target.value })} /></FormField>}
      </>}
      <FormField label={t('rules.surface.entryText')} error={props.fields.get(textField(index))?.error}>
        <textarea className={ui.configTextarea} data-entry-text="" aria-label={t('rules.surface.entryText')} rows={3} readOnly={props.disabled}
          value={String(entry.text ?? '')} onChange={event => {
            const text = event.currentTarget.value
            if (text) props.fields.delete(textField(index))
            update(index, { text })
          }} />
      </FormField>
      {chooseSection && key === 'replace' && props.fields.has(textField(index)) && <Button variant="outline"
        disabled={props.disabled || entry.match === ''} onClick={event => {
          event.currentTarget.parentElement?.querySelector<HTMLTextAreaElement>('[data-entry-text]')?.focus({ preventScroll: true })
          props.fields.delete(textField(index))
          props.onDraft()
          if (save) queueMicrotask(save)
        }}>{t('rules.section.replaceEmpty')}</Button>}
    </div>)}
    {chooseSection ? <SystemSectionPicker t={t} sessionId={props.sessionId} label={label} disabled={props.disabled} onChange={add} />
      : <div><Button icon={!props.sections} aria-label={label} data-action-hint="" disabled={props.disabled} onClick={() => add('')}>
        {key === 'replace' ? <IconReplaceOutlineRegular /> : <IconAddOutlineRegular />}{props.sections && label}
      </Button></div>}
  </div>
}

function TextSurfaceFields(props: SurfaceProps & { target: 'sections' | 'contexts' }): ReactNode {
  const { t, value, target } = props
  const mode = target === 'contexts' && value.clear === true ? 'clear' : value.keep !== undefined ? 'keep' : value.remove !== undefined ? 'remove' : ''
  const options: [string, PromptToolLocaleKey][] = [['', 'rules.surface.unrestricted'], ...(target === 'sections' ? [['keep', 'rules.surface.keep'] as [string, PromptToolLocaleKey]] : []), ['remove', 'rules.surface.remove'], ...(target === 'contexts' ? [['clear', 'rules.surface.clear'] as [string, PromptToolLocaleKey]] : [])]
  return <>
    <Mode {...props} label={t('rules.surface.textMode')} value={mode} options={options} onChange={next => {
      if (mode) cleared(props.fields, `${props.fieldKey}:${mode}`)
      if (next === 'clear') {
        cleared(props.fields, `${props.fieldKey}:add`)
        cleared(props.fields, `${props.fieldKey}:replace`)
      }
      props.onChange(patched(value, { ...(target === 'sections' ? { keep: undefined } : { clear: undefined }), remove: undefined,
        ...(next === 'clear' ? { clear: true, add: undefined, replace: undefined } : next === '' ? {} : { [next]: Array.isArray(value[mode]) ? value[mode] : [] }) }))
    }} />
    {(mode === 'keep' || mode === 'remove') && <NameList {...props} sections={target === 'sections'} fieldKey={`${props.fieldKey}:${mode}`} label={t(mode === 'keep' ? 'rules.surface.keptNames' : 'rules.surface.removedNames')}
      value={value[mode]} onChange={next => props.onChange({ ...value, [mode]: next })} />}
    {mode !== 'clear' && <div className={css.entryEditors}>
      <AddedEntries {...props} sections={target === 'sections'} />
      <AddedEntries {...props} sections={target === 'sections'} entryKey="replace" />
      {target === 'sections' && <AddedEntries {...props} sections entryKey="append" />}
    </div>}
    <RuleParameterFields {...props} omit={target === 'sections' ? ['keep', 'remove', 'add', 'replace', 'append'] : ['clear', 'remove', 'add', 'replace']} />
  </>
}

type VisibilityProps = SurfaceProps & { rule: RuleDefinition }

function ToolNames(props: VisibilityProps & { list: 'allow' | 'deny' }): ReactNode {
  const { t, value, list, disabled } = props
  const tools = value[list]
  const label = t(list === 'allow' ? 'rules.surface.fixedTools' : 'rules.surface.deniedTools')
  const count = tools === undefined ? t('rules.surface.notSet')
    : !names(tools) ? t('rules.surface.invalidList')
    : list === 'allow' && !tools.length ? t('rules.surface.emptyAllow')
    : t('rules.itemCount', { count: tools.length })
  const summary = useRef<HTMLElement>(null)
  const save = useContext(AutoSaveSelection)
  const [confirm, setConfirm] = useState<'remove' | 'empty'>()
  const removal = useMemo(() => list === 'allow' && tools !== undefined && !disabled ? toolAllowRemoval(props.rule, value) : undefined,
    [list, tools, disabled, props.rule, value])
  const removeHint = removal === 'catalog' ? t('rules.surface.linkedCatalog')
    : removal === 'options' ? t('rules.surface.linkedOptions', { options: [
      value.discovery !== undefined && t('rules.surface.dynamic'),
      value.requireMatch === true && t('triggers.label.requireMatch'),
    ].filter(Boolean).join(t('rules.steps.listSeparator')) })
    : list === 'deny' && names(value.allow) ? t('rules.surface.denyHint') : undefined
  const action = t(confirm === 'empty' ? 'rules.surface.clearLast' : 'rules.surface.removeAllow')
  const fieldKey = `${props.fieldKey}:${list}`
  return <details className={`${css.propertySummary} ${css.toolNames} ${ui.foldCard}`}>
    <summary ref={summary} data-action-hint={list === 'allow' && names(tools) && !tools.length ? removeHint : undefined}>
      <IconChevronDownOutlineRegular className={ui.chevron} />{label}<span>{count}</span>
    </summary>
    <div>
      <NameList {...props} toolList removeHint={removeHint} fieldKey={fieldKey} label={label} value={tools} onChange={next => {
        if (list === 'allow' && names(next) && next.length === 0 && names(tools) && tools.length) setConfirm('empty')
        else props.onChange({ ...value, [list]: next })
      }} />
      {typeof removal === 'object' && <Button icon data-danger aria-label={t('rules.surface.removeAllow')} data-action-hint="" onClick={() => setConfirm('remove')}><IconUnlockOutlineRegular /></Button>}
    </div>
    {confirm && !disabled && <ConfirmDialog title={action}
      description={t(confirm === 'empty' ? 'rules.surface.clearLastHint' : 'rules.surface.removeAllowHint')}
      confirmLabel={action} cancelLabel={t('triggers.cancel')}
      returnFocusRef={summary} onCancel={() => setConfirm(undefined)} onConfirm={() => {
        const next = confirm === 'remove' ? removal : { ...value, allow: [] }
        if (typeof next !== 'object') return
        cleared(props.fields, fieldKey)
        props.onChange(next)
        if (save) queueMicrotask(save)
      }} />}
  </details>
}

function validDiscovery(value: unknown): boolean {
  return record(value) && value.kind === 'tools'
    && (value.releaseIdle === undefined || typeof value.releaseIdle === 'boolean')
}

function DiscoveryFields(props: SurfaceProps & { hasAllow: boolean }): ReactNode {
  const { t, value, disabled, fields, hasAllow } = props
  const fieldKey = `${props.fieldKey}:discovery`
  const enabled = value.discovery !== undefined
  const discovery = record(value.discovery) ? value.discovery : undefined
  const invalid = enabled && !validDiscovery(discovery)
  const [confirm, setConfirm] = useState(false)
  const [previous, setPrevious] = useState<{ fields: FieldContext['fields']; fieldKey: string; discovery: RecordValue }>()
  const restore = previous?.fields === fields && previous.fieldKey === fieldKey ? previous.discovery : undefined
  const save = useContext(AutoSaveSelection)
  const update = (next: unknown): void => props.onChange(patched(value, { discovery: next }))
  return <>
    <div className={css.surfaceSwitchRow}><span>{t('rules.surface.dynamic')}</span><Switch label={t('rules.surface.dynamic')} checked={enabled}
      disabled={disabled || (!hasAllow && !enabled)} onChange={on => {
        if (on) { update(restore ?? { kind: 'tools' }); setPrevious(undefined) }
        else if (invalid || discovery && Object.keys(discovery).length > 1) setConfirm(true)
        else update(undefined)
      }} /></div>
    {!hasAllow && <small>{t('rules.surface.needsAllow')}</small>}
    {!enabled && restore && hasAllow && <small>{t('rules.surface.restoreDiscovery')}</small>}
    {invalid ? <>
      <div className={css.error} role="alert">{t('rules.surface.invalidDiscovery')}</div>
      <TriggerJsonField {...props} fieldKey={fieldKey} label={t('rules.surface.dynamic')} shape="object" value={value.discovery} onChange={update} />
    </> : discovery && <>
      <HintTooltip label={t('rules.surface.releaseIdleHint')}>
        <div className={css.surfaceSwitchRow} data-hint-side>
          <span>{t('rules.surface.releaseIdle')}</span>
          <Switch label={t('rules.surface.releaseIdle')} checked={discovery.releaseIdle === true} disabled={disabled}
            onChange={releaseIdle => update({ ...discovery, releaseIdle })} />
        </div>
      </HintTooltip>
    </>}
    {confirm && !disabled && <ConfirmDialog title={t('rules.surface.disableDiscovery')}
      description={t(invalid ? 'rules.surface.resetDiscovery' : 'rules.surface.disableDiscoveryHint')}
      confirmLabel={t('rules.surface.disableDiscovery')} cancelLabel={t('triggers.cancel')} onCancel={() => setConfirm(false)} onConfirm={() => {
        if (discovery && !invalid) setPrevious({ fields, fieldKey, discovery })
        cleared(fields, fieldKey)
        update(undefined)
        if (save) queueMicrotask(save)
      }} />}
  </>
}

export function VisibilityFields(props: VisibilityProps & { sessionId?: string }): ReactNode {
  const { t, value, sessionId } = props
  const hasAllow = names(value.allow)
  return <>
    <div className={css.toolLists}>
      {!sessionId ? <small className={css.status}>{t('rules.catalog.offline')}</small>
        : (value.allow === undefined || names(value.allow)) && (value.deny === undefined || names(value.deny))
          ? <ToolCatalog key={sessionId} t={t} sessionId={sessionId} disabled={props.disabled}
              allow={value.allow} deny={value.deny} discovery={validDiscovery(value.discovery)}
              onChange={lists => props.onChange({ ...value, ...lists })} />
          : <small className={css.status}>{t('rules.surface.invalidList')}</small>}
      <ToolNames {...props} list="allow" />
      <ToolNames {...props} list="deny" />
    </div>
    <div className={css.visibilityOptions}>
      <DiscoveryFields {...props} hasAllow={hasAllow} />
      <HintTooltip label={t('rules.surface.requireMatchHint')}>
        <div className={css.surfaceSwitchRow} data-hint-side>
          <span>{t('triggers.label.requireMatch')}</span>
          <Switch label={t('triggers.label.requireMatch')} checked={value.requireMatch === true}
            disabled={props.disabled || (!hasAllow && value.requireMatch !== true)} onChange={next => props.onChange({ ...value, requireMatch: next })} />
        </div>
      </HintTooltip>
    </div>
    <RuleParameterFields {...props} omit={['id', 'kind', 'allow', 'deny', 'discovery', 'requireMatch', 'maxPerTurn']} />
  </>
}

export function AssemblyFields(props: SurfaceProps): ReactNode {
  const { t, value } = props
  if (!record(value.target)) return <TriggerJsonField {...props} fieldKey={`${props.fieldKey}:target`} label={t('triggers.label.target')} value={value.target} shape="object" onChange={target => props.onChange({ ...value, target })} />
  const target = value.target
  const set = (key: string, next: unknown): void => props.onChange({ ...value, target: patched(target, { [key]: next }) })
  return <div className={css.surfaceFields}>
    {(['sections', 'contexts'] as const).map(key => {
      const enabled = target[key] !== undefined, fieldKey = `${props.fieldKey}:target:${key}`, label = t(`rules.surface.${key}`)
      const context = { ...props, value: asTriggerRecord(target[key]), fieldKey, onChange: (next: RecordValue) => set(key, next) }
      return <section key={key} className={css.surfaceSection} aria-label={label}>
        <div className={css.surfaceSwitchRow}><span>{label}</span><Switch label={t('rules.surface.editTarget', { target: label })} checked={enabled} disabled={props.disabled}
          onChange={next => { cleared(props.fields, fieldKey); set(key, next ? {} : undefined) }} /></div>
        {enabled && (record(target[key]) ? <TextSurfaceFields {...context} target={key} />
          : <TriggerJsonField {...props} label={label} value={target[key]} shape="object" fieldKey={fieldKey} onChange={next => set(key, next)} />)}
      </section>
    })}
    {(['toolDescriptions', 'skillDescriptions'] as const).map(key => <section key={key} className={css.surfaceSection} aria-label={t(`rules.surface.${key}`)}>
      <div className={css.surfaceSwitchRow}><span>{t(`rules.surface.${key}`)}</span><Switch label={t('rules.surface.editTarget', { target: t(`rules.surface.${key}`) })}
        checked={target[key] !== undefined} disabled={props.disabled} onChange={enabled => { cleared(props.fields, `${props.fieldKey}:target:${key}`); set(key, enabled ? [] : undefined) }} /></div>
      {target[key] !== undefined && <AddedEntries {...props} value={{ replace: target[key] }} entryKey="replace" toolDescription={key === 'toolDescriptions'} skillDescription={key === 'skillDescriptions'}
        fieldKey={`${props.fieldKey}:target:${key}`} onChange={next => set(key, next.replace)} />}
    </section>)}
    <RuleParameterFields {...props} fieldKey={`${props.fieldKey}:target`} value={target} omit={['sections', 'contexts', 'toolDescriptions', 'skillDescriptions']} onChange={next => props.onChange({ ...value, target: next })} />
    <RuleParameterFields {...props} omit={['id', 'kind', 'target']} />
  </div>
}

export function MessageFilterFields(props: SurfaceProps): ReactNode {
  const { t, value } = props
  const mode = ['sources', 'keepKinds', 'blockKinds'].find(key => value[key] !== undefined) ?? ''
  return <div className={css.surfaceFields}>
    <Mode {...props} label={t('rules.surface.sourceMode')} value={mode} options={[[ '', 'rules.surface.unrestricted' ], [ 'sources', 'rules.surface.strictSources' ], [ 'keepKinds', 'rules.surface.incrementalSources' ], [ 'blockKinds', 'rules.surface.excludeSources' ]]}
      onChange={next => {
        if (next === mode) return
        if (mode) cleared(props.fields, `${props.fieldKey}:${mode}`)
        const updated = patched(value, { sources: undefined, keepKinds: undefined, blockKinds: undefined })
        if (next) updated[next] = mode === 'blockKinds' || next === 'blockKinds' ? [] : value[mode] ?? []
        props.onChange(updated)
      }} />
    {mode !== '' && <NameList {...props} key={mode} fieldKey={`${props.fieldKey}:${mode}`} label={t(mode === 'blockKinds' ? 'rules.surface.excludedSources' : 'rules.surface.keptSources')} value={value[mode]} onChange={next => props.onChange({ ...value, [mode]: next })} />}
    <NameList {...props} fieldKey={`${props.fieldKey}:blockPlugins`} label={t('rules.surface.blockPlugins')} value={value.blockPlugins}
      onChange={next => props.onChange({ ...value, blockPlugins: next })} />
    <RuleParameterFields {...props} omit={['id', 'kind', 'sources', 'keepKinds', 'blockKinds', 'blockPlugins']} />
  </div>
}
