import type { ReactNode } from 'react'
import type { PromptToolLocaleKey } from '../../locales.ts'
import { Button } from '../../ui/Button.tsx'
import { FormField } from '../../ui/FormField.tsx'
import { IconChevronDownOutlineRegular } from '../../ui/icons.tsx'
import { MenuSelect } from '../../ui/MenuSelect.tsx'
import { Switch } from '../../ui/Switch.tsx'
import { TagInput } from '../../ui/TagInput.tsx'
import { TextInput } from '../../ui/TextInput.tsx'
import { RuleParameterFields, cleared, type FieldContext } from './RuleFields.tsx'
import { TriggerJsonField, asTriggerRecord } from './RuleJsonField.tsx'
import { CloseButton } from './RuleStepCard.tsx'
import ui from '../../ui/controls.module.css'
import css from './rules.module.css'

type RecordValue = Record<string, unknown>
type SurfaceProps = FieldContext & { value: RecordValue; onChange: (value: RecordValue) => void }
const record = (value: unknown): value is RecordValue => value !== null && typeof value === 'object' && !Array.isArray(value)
const names = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')

function patched(value: RecordValue, patch: RecordValue): RecordValue {
  const next = { ...value, ...patch }
  for (const key of Object.keys(patch)) if (patch[key] === undefined) delete next[key]
  return next
}

function NameList(props: FieldContext & { toolList?: boolean; label: string; value: unknown; onChange: (value: unknown) => void }): ReactNode {
  if (props.value !== undefined && !names(props.value)) return <TriggerJsonField {...props} shape="array" />
  const { t, toolList, label } = props
  const value = props.value ?? []
  const editor = <TagInput label={label} value={value} compactList={toolList} disabled={props.disabled}
    placeholder={t(toolList ? 'rules.surface.addTool' : 'rules.tokens.placeholder')}
    removeLabel={tag => t('rules.tokens.remove', { tag })} onChange={props.onChange} />
  if (!toolList) return editor
  return <details className={`${css.propertySummary} ${css.toolNames}`}>
    <summary>{label}<span>{t('rules.surface.toolCount', { count: value.length })}</span><IconChevronDownOutlineRegular /></summary>
    {editor}
  </details>
}

function Mode(props: { row?: boolean; t: SurfaceProps['t']; label: string; value: string; options: [string, PromptToolLocaleKey][]; disabled?: boolean; onChange: (value: string) => void }): ReactNode {
  return <FormField className={props.row ? css.fieldRow : undefined} label={props.label}><MenuSelect compact ariaLabel={props.label} value={props.value} disabled={props.disabled}
    options={props.options.map(([value, label]) => ({ value, label: props.t(label) }))} onChange={props.onChange} /></FormField>
}


function AddedEntries(props: SurfaceProps & { entryKey?: 'add' | 'replace'; toolDescription?: boolean; skillDescription?: boolean }): ReactNode {
  const { t, value } = props
  const key = props.entryKey ?? 'add', label = t(key === 'replace' ? 'rules.surface.replaceEntries' : 'rules.surface.addEntries')
  const entries = value[key]
  const set = (next: unknown): void => { cleared(props.fields, `${props.fieldKey}:${key}`); props.onChange({ ...value, [key]: next }) }
  if (entries !== undefined && (!Array.isArray(entries) || !entries.every(record))) return <TriggerJsonField {...props}
    label={label} fieldKey={`${props.fieldKey}:${key}`} value={entries} shape="array" onChange={set} />
  return <div className={css.surfaceGroup}>
    {(entries as RecordValue[] | undefined)?.map((entry, index) => <div key={index} className={css.surfaceEntry}>
      <div className={css.surfaceHeading}><FormField label={t('rules.surface.entryName')}><TextInput aria-label={t('rules.surface.entryName')} readOnly={props.disabled}
        value={String(entry.name ?? '')} onChange={event => set((entries as RecordValue[]).map((item, at) => at === index ? { ...item, name: event.target.value } : item))} /></FormField>
        <CloseButton label={t('rules.surface.removeEntry', { index: index + 1 })} disabled={props.disabled}
          onClick={() => set((entries as RecordValue[]).filter((_, at) => at !== index))} /></div>
      {props.toolDescription && <FormField label={t('rules.surface.parameter')} hint={t('rules.surface.parameterHint')} hintMode="tooltip"><TextInput aria-label={t('rules.surface.parameter')} readOnly={props.disabled}
        value={String(entry.parameter ?? '')} onChange={event => set((entries as RecordValue[]).map((item, at) => at === index ? patched(item, { parameter: event.target.value === '' ? undefined : event.target.value }) : item))} /></FormField>}
      {key === 'replace' && <>
        {!props.toolDescription && !props.skillDescription && <div className={css.surfaceSwitchRow}><span>{t('rules.surface.matchEnabled')}</span><Switch label={t('rules.surface.matchEnabled')}
          checked={entry.match !== undefined} disabled={props.disabled}
          onChange={enabled => set((entries as RecordValue[]).map((item, at) => at === index ? patched(item, { match: enabled ? '' : undefined }) : item))} /></div>}
        {Array.isArray(entry.match) ? <TriggerJsonField {...props} fieldKey={`${props.fieldKey}:${key}:${index}:match`} label={t('rules.surface.entryMatch')} value={entry.match} shape="array"
          onChange={match => set((entries as RecordValue[]).map((item, at) => at === index ? { ...item, match } : item))} />
          : (props.toolDescription || props.skillDescription || entry.match !== undefined) && <FormField label={t('rules.surface.entryMatch')}><textarea className={ui.configTextarea} aria-label={t('rules.surface.entryMatch')} rows={3} readOnly={props.disabled}
          value={String(entry.match ?? '')} onChange={event => set((entries as RecordValue[]).map((item, at) => at === index ? { ...item, match: event.target.value } : item))} /></FormField>}
      </>}
      <FormField label={t('rules.surface.entryText')}><textarea className={ui.configTextarea} aria-label={t('rules.surface.entryText')} rows={3} readOnly={props.disabled}
        value={String(entry.text ?? '')} onChange={event => set((entries as RecordValue[]).map((item, at) => at === index ? { ...item, text: event.target.value } : item))} /></FormField>
    </div>)}
    <div><Button variant="outline" disabled={props.disabled} onClick={() => set([...(entries as RecordValue[] | undefined ?? []), { name: '', text: '', ...(props.toolDescription || props.skillDescription ? { match: '' } : {}) }])}>{label}</Button></div>
  </div>
}

function TextSurfaceFields(props: SurfaceProps & { target: 'sections' | 'contexts' }): ReactNode {
  const { t, value, target } = props
  const mode = target === 'contexts' && value.clear === true ? 'clear' : value.keep !== undefined ? 'keep' : value.remove !== undefined ? 'remove' : ''
  const options: [string, PromptToolLocaleKey][] = [['', 'rules.surface.unrestricted'], ...(target === 'sections' ? [['keep', 'rules.surface.keep'] as [string, PromptToolLocaleKey]] : []), ['remove', 'rules.surface.remove'], ...(target === 'contexts' ? [['clear', 'rules.surface.clear'] as [string, PromptToolLocaleKey]] : [])]
  return <>
    <Mode {...props} label={t('rules.surface.textMode')} value={mode} options={options} onChange={next => {
      cleared(props.fields, props.fieldKey)
      props.onChange(patched(value, { ...(target === 'sections' ? { keep: undefined } : { clear: undefined }), remove: undefined,
        ...(next === 'clear' ? { clear: true, add: undefined, replace: undefined } : next === '' ? {} : { [next]: Array.isArray(value[mode]) ? value[mode] : [] }) }))
    }} />
    {(mode === 'keep' || mode === 'remove') && <NameList {...props} fieldKey={`${props.fieldKey}:${mode}`} label={t(mode === 'keep' ? 'rules.surface.keptNames' : 'rules.surface.removedNames')}
      value={value[mode]} onChange={next => props.onChange({ ...value, [mode]: next })} />}
    {mode !== 'clear' && <AddedEntries {...props} />}
    {mode !== 'clear' && <AddedEntries {...props} entryKey="replace" />}
    <RuleParameterFields {...props} omit={target === 'sections' ? ['keep', 'remove', 'add', 'replace'] : ['clear', 'remove', 'add', 'replace']} />
  </>
}

export function VisibilityFields(props: SurfaceProps): ReactNode {
  const { t, value } = props
  const patch = (change: RecordValue): void => props.onChange(patched(value, change))
  const mode = value.allow !== undefined ? 'allow' : 'deny'
  const discovery = record(value.discovery) ? value.discovery : undefined
  return <>
    <Mode {...props} row label={t('rules.surface.toolMode')} value={mode} options={[['allow', 'rules.surface.allow'], ['deny', 'rules.surface.deny']]}
      onChange={next => { cleared(props.fields, `${props.fieldKey}:${next}`); patch({ [next]: value[next] ?? [] }) }} />
    <NameList {...props} key={mode} toolList fieldKey={`${props.fieldKey}:${mode}`} label={t(mode === 'allow' ? 'rules.surface.fixedTools' : 'rules.surface.deniedTools')}
      value={value[mode]} onChange={next => patch({ [mode]: next })} />
    <div className={css.visibilityOptions}>
      <div className={css.surfaceSwitchRow}><span>{t('rules.surface.dynamic')}</span><Switch label={t('rules.surface.dynamic')} checked={discovery !== undefined} disabled={props.disabled}
        onChange={enabled => patch({ discovery: enabled ? { tool: '', key: '' } : undefined })} /></div>
      {discovery !== undefined && <div className={css.surfaceColumns}>{(['tool', 'key'] as const).map(key => <FormField key={key} label={t(key === 'tool' ? 'rules.surface.discoveryTool' : 'rules.surface.argumentKey')}>
        <TextInput aria-label={t(key === 'tool' ? 'rules.surface.discoveryTool' : 'rules.surface.argumentKey')} readOnly={props.disabled}
          placeholder={key === 'tool' ? 'tool_search' : 'toolNames'} value={String(discovery[key] ?? '')}
          onChange={event => patch({ discovery: { ...discovery, [key]: event.target.value } })} />
      </FormField>)}</div>}
      <div className={css.surfaceSwitchRow}><span>{t('triggers.label.requireMatch')}</span><Switch label={t('triggers.label.requireMatch')} checked={value.requireMatch === true}
        disabled={props.disabled || mode === 'deny'} onChange={next => patch({ requireMatch: next })} /></div>
    </div>
    <RuleParameterFields {...props} omit={['id', 'kind', 'allow', 'deny', 'discovery', 'requireMatch']} />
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
