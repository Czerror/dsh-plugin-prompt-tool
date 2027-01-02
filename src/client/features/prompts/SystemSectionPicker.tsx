import { useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import type { BridgeResponse } from '../../../shared/bridge-contract.ts'
import { bridgeCall } from '../../data/bridge-client.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { AutoSaveSelection } from '../../ui/AutoSaveSelection.ts'
import { Button } from '../../ui/Button.tsx'
import { DialogSurface } from '../../ui/DialogSurface.tsx'
import { HintTooltip } from '../../ui/HintTooltip.tsx'
import { IconChevronDownOutlineRegular, IconRefreshOutlineRegular } from '../../ui/icons.tsx'
import { SearchInput } from '../../ui/SearchInput.tsx'
import css from './rules.module.css'

type PickerProps = {
  t: PromptToolTranslate
  sessionId?: string
  disabled?: boolean
  label: string
} & ({ multiple: true; value: string[]; onChange: (names: string[]) => void }
  | { multiple?: false; value?: string; onChange: (name: string) => void })

type Result = BridgeResponse<'systemSections'>

function sectionLabel(t: PromptToolTranslate, name: string) {
  switch (name) {
    case 'harness:identity': return t('rules.section.identity')
    case 'deployment:persona-prefix': return t('persona.prefix.aria')
    case 'deployment:persona-suffix': return t('persona.suffix.aria')
  }
}

function Preview({ t, sessionId, name }: Pick<PickerProps, 't' | 'sessionId'> & { name: string }): ReactNode {
  const [result, setResult] = useState<Result>()
  useEffect(() => { void bridgeCall(t, 'systemSections', { sessionId, name }).then(setResult) }, [sessionId, name, t])
  if (!result) return <span role="status">{t('app.loading')}</span>
  if (!result.ok) return <span role="alert" className={css.error}>{result.message ?? t('store.bridgeUnavailable')}</span>
  const section = sessionId && !result.value.sessionActive ? undefined : result.value.section
  return <>
    {section?.recent && <span role="status" className={css.status}>{t('rules.section.recent')}</span>}
    {section?.redacted && <span role="status">{t('rules.section.redacted')}</span>}
    {section?.text ? <pre tabIndex={0} className={css.sectionPreview}>{section.text}</pre>
      : !section?.redacted && <span role="status">{t('rules.section.unavailable')}</span>}
    {section?.truncated && <span role="status">{t('rules.section.truncated')}</span>}
  </>
}

function SectionChoices({ picker, close }: { picker: PickerProps; close: () => void }): ReactNode {
  const { t, sessionId, disabled } = picker
  const save = useContext(AutoSaveSelection)
  const search = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [catalog, setCatalog] = useState<Result>()
  const [preview, setPreview] = useState<string>()
  const initial = picker.multiple ? picker.value : picker.value ? [picker.value] : []
  const [selected, setSelected] = useState(initial)
  const load = () => {
    setPreview(undefined)
    setCatalog(undefined)
    void bridgeCall(t, 'systemSections', { sessionId }).then(setCatalog)
  }
  useEffect(load, [sessionId, t])

  const active = catalog?.ok && catalog.value.sessionActive
  const registered = new Set(catalog?.ok ? catalog.value.names : [])
  const names = new Set([...registered, ...initial, ...selected])
  const needle = query.toLowerCase()
  const visible = [...names].map(name => ({ name, label: registered.has(name) && sectionLabel(t, name) }))
    .filter(({ name, label }) => name.toLowerCase().includes(needle) || label && label.toLowerCase().includes(needle))
  const custom = query.trim() && !names.has(query)
  const commit = () => {
    close()
    if (save) queueMicrotask(save)
  }
  const choose = (name: string) => {
    if (disabled) return
    if (!picker.multiple) { picker.onChange(name); commit(); return }
    setSelected(selected.includes(name) ? selected.filter(item => item !== name) : [...selected, name])
    if (!registered.has(name) && !initial.includes(name)) { setQuery(''); search.current?.focus() }
  }
  return <DialogSurface compact title={picker.label} closeLabel={t('choice.close')} onClose={close} initialFocusRef={search}
    footer={picker.multiple && <div className={css.catalogFooter}>
      <span className={css.status} role="status">{t('rules.itemCount', { count: selected.length })}</span>
      <Button variant="primary" disabled={disabled} onClick={() => { picker.onChange(selected); commit() }}>{t('rules.section.apply')}</Button>
    </div>}>
    <div className={`${css.catalogSearch} ${css.sectionRow}`}>
      <SearchInput ref={search} aria-label={t('rules.section.search')} value={query}
        onChange={event => { setQuery(event.currentTarget.value); setPreview(undefined) }}
        onKeyDown={event => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
          event.preventDefault()
          if (names.has(query)) choose(query)
          else if (visible.length === 1) choose(visible[0]!.name)
          else if (!visible.length && custom && catalog) choose(query)
        }} />
      <HintTooltip label={t('rules.section.refresh')}><Button icon disabled={!catalog} aria-label={t('rules.section.refresh')}
        onClick={() => { search.current?.focus(); load() }}><IconRefreshOutlineRegular /></Button></HintTooltip>
    </div>
    {!catalog ? <span role="status">{t('app.loading')}</span>
      : !catalog.ok ? <span role="alert" className={css.error}>{catalog.message ?? t('store.bridgeUnavailable')}</span>
        : !active && <HintTooltip label={t('rules.section.presetsHint')}><span tabIndex={0} className={css.status}>{t('rules.section.presets')}</span></HintTooltip>}
    {custom && <Button variant="outline" className={css.sectionName} onClick={() => choose(query)}>{t('rules.section.custom', { name: query })}</Button>}
    {visible.map(({ name, label }) => <div key={name} className={css.sectionOption}>
      <div className={css.sectionRow}>
        <Button className={css.sectionName} aria-pressed={selected.includes(name)} onClick={() => choose(name)}>
          <span>{label && <strong>{label} · </strong>}{name}</span>
        </Button>
        {registered.has(name) && (!sessionId || active) && <Button aria-label={t('rules.section.preview', { name })} aria-expanded={preview === name}
          onClick={() => setPreview(preview === name ? undefined : name)}>{t('rules.section.original')}</Button>}
      </div>
      {preview === name && <Preview t={t} sessionId={sessionId} name={name} />}
    </div>)}
  </DialogSurface>
}

export function SystemSectionPicker(props: PickerProps): ReactNode {
  const [open, setOpen] = useState(false)
  const selected = props.multiple ? props.value.join(props.t('rules.steps.listSeparator')) : props.value
  return <>
    <Button variant="outline" className={css.sectionTrigger} aria-haspopup="dialog" aria-expanded={open}
      aria-label={selected ? `${props.label} · ${selected}` : props.label} disabled={props.disabled}
      data-action-hint={props.t('rules.section.hint')} onClick={() => setOpen(true)}>
      <span>{selected || props.label}</span><IconChevronDownOutlineRegular />
    </Button>
    {open && <SectionChoices key={props.sessionId} picker={props} close={() => setOpen(false)} />}
  </>
}
