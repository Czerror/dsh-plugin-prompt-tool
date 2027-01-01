import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { ModuleSummary } from '../../../shared/bridge-contract.ts'
import { resourceRefId, resourceRefKey, type ModuleResources, type ResourceRef } from '../../../shared/resource-refs.ts'
import { writableModuleTargets } from '../../data/module-subject.ts'
import { canSubmitRules } from '../../data/rule-drafts.ts'
import type { RuleRow } from '../../data/rule-list.ts'
import type { ModuleActionsPort, ModuleFactsPort, NoticePort } from '../../data/store-ports.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { Button } from '../../ui/Button.tsx'
import { DialogSurface } from '../../ui/DialogSurface.tsx'
import { IconAddOutlineRegular, IconCloseFillRegular } from '../../ui/icons.tsx'
import { Switch } from '../../ui/Switch.tsx'
import { TextInput } from '../../ui/TextInput.tsx'
import ui from '../../ui/controls.module.css'
import css from './capabilities.module.css'

type Store = ModuleActionsPort & ModuleFactsPort & NoticePort

function moduleLabel(module: ModuleSummary) {
  return module.name && module.name !== module.id ? `${module.name} · ${module.id}` : module.id
}

function useResources(store: Store, t: PromptToolTranslate, id: string) {
  const [result, setResult] = useState<{ id: string; value?: ModuleResources; error?: string }>()
  const { readResources } = store.moduleActions
  useEffect(() => {
    if (!id) return
    let active = true
    void readResources(id).then(response => {
      if (active) setResult(response.ok ? { id, value: response.value } : { id, error: response.message ?? t('card.operationFailed') })
    })
    return () => { active = false }
  }, [id, readResources, t])
  return result?.id === id ? result : undefined
}

function resourceLabel(ref: ResourceRef, t: PromptToolTranslate, name?: string) {
  const id = resourceRefId(ref)
  if (ref.kind === 'capability') name = t(`capability.title.${ref.use}`)
  const audience = ref.kind === 'capability' && ref.audience ? t(`audience.${ref.audience}`) : undefined
  return [t(`refs.${ref.kind}`), name !== id && name, id, audience].filter(Boolean).join(' · ')
}

function ReferenceEditor({ t, store, target, refs, edit }: {
  t: PromptToolTranslate; store: Store; target: string; refs: ResourceRef[]; edit: (refs: ResourceRef[]) => void
}) {
  const sources = writableModuleTargets(store.meta.modules).filter(module => module.id !== target)
  const [source, setSource] = useState('')
  const [key, setKey] = useState('')
  const catalog = useResources(store, t, source)
  const sourcePicker = useRef<HTMLSelectElement>(null)
  const used = new Set(refs.map(resourceRefKey))
  const options = catalog?.value?.resources.filter(({ ref }) => !used.has(resourceRefKey(ref))) ?? []
  const choice = options.find(({ ref }) => resourceRefKey(ref) === key) ?? options[0]
  return <>
    <label className={ui.configField}>{t('refs.source')}
      <select ref={sourcePicker} disabled={!sources.length} value={source} onChange={event => { setSource(event.target.value); setKey('') }}>
        <option value="">{t(sources.length ? 'choice.empty' : 'refs.empty')}</option>
        {sources.map(module => <option key={module.id} value={module.id}>{moduleLabel(module)}</option>)}
      </select>
    </label>
    {source && !catalog && <p role="status">{t('app.loading')}</p>}
    {catalog?.error && <p role="alert">{catalog.error}</p>}
    {catalog?.value && (choice ? <div className={css.catalog}>
      <select aria-label={t('refs.catalog')} value={resourceRefKey(choice.ref)} onChange={event => setKey(event.target.value)}>
        {options.map(({ ref, name }) => <option key={resourceRefKey(ref)} value={resourceRefKey(ref)}>{resourceLabel(ref, t, name)}</option>)}
      </select>
      <Button variant="outline" onClick={() => {
        edit([...refs, choice.ref])
        if (options.length === 1) sourcePicker.current?.focus()
      }}>
        <IconAddOutlineRegular />{t('refs.add')}
      </Button>
    </div> : <p role="status">{t('refs.empty')}</p>)}
    <strong>{t('refs.count', { count: refs.length })}</strong>
    {refs.map((ref, index) => {
      const owner = sources.find(module => module.id === ref.moduleId)
      const title = `${owner ? moduleLabel(owner) : ref.moduleId} / ${resourceLabel(ref, t)}`
      const update = (next: ResourceRef) => edit(refs.map((current, i) => i === index ? next : current))
      return <div className={css.reference} key={resourceRefKey(ref)}>
        <span>{title}</span>
        <Switch label={t('rules.enable', { name: title })} checked={ref.enabled !== false} onChange={enabled => update({ ...ref, enabled })} />
        <Button icon aria-label={t('capability.remove', { name: title })} onClick={() => {
          edit(refs.filter((_, i) => i !== index))
          sourcePicker.current?.focus()
        }}><IconCloseFillRegular /></Button>
        {ref.kind === 'variable' && <label>{t('refs.alias')}
          <TextInput aria-label={`${t('refs.alias')} · ${ref.moduleId} / ${ref.key}`} placeholder={ref.key} value={ref.as ?? ''}
            onChange={event => update({ ...ref, as: event.target.value || undefined })} />
        </label>}
      </div>
    })}
  </>
}

export function ResourceDialog(props: {
  t: PromptToolTranslate; store: Store; onClose: () => void; onSaved?: () => void
} & ({ moduleId: string; rows?: never } | { rows: readonly RuleRow[]; moduleId?: never })): ReactNode {
  const { t, store, rows, onClose } = props
  const [target, setTarget] = useState(props.moduleId ?? '')
  const [name, setName] = useState('')
  const [selected, setSelected] = useState(new Set<string>())
  const [disableDirect, setDisableDirect] = useState(true)
  const [draft, edit] = useState<ResourceRef[]>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const selector = useRef<HTMLSelectElement>(null)
  const targets = writableModuleTargets(store.meta.modules)
  const destination = targets.find(module => module.id === target)
  const catalog = useResources(store, t, target)
  const saved = catalog?.value?.resourceRefs ?? []
  const used = new Set(saved.map(resourceRefKey))
  const sources = new Set(targets.filter(module => module.id !== target && !module.ruleEngineDisabled).map(module => module.id))
  const options = rows?.flatMap(({ moduleId, draft, entry, unsaved, identity }) => {
    if (!sources.has(moduleId) || unsaved || !draft.definitionRevision || !canSubmitRules(draft, entry.key)
      || entry.previousId !== entry.value.id || draft.publicationPending) return []
    const ref = { kind: 'rule' as const, moduleId, ruleId: entry.value.id }
    return used.has(resourceRefKey(ref)) ? [] : [{ identity, ref, name: entry.value.name, revision: draft.definitionRevision, enabled: entry.value.enabled !== false }]
  })
  const picked = options?.filter(item => selected.has(item.identity)) ?? []
  const title = rows ? t('refs.compose') : `${t('refs.manage')} · ${destination?.name || target}`
  const ready = (target ? !!catalog?.value && !!destination : !!name.trim()) && (rows ? !!picked.length : !!draft)
  const submit = async () => {
    if (!ready || busy) return
    setBusy(true)
    setError('')
    const direct = disableDirect ? picked.filter(item => item.enabled) : []
    const response = await store.moduleActions.compose({
      ...(target ? { moduleId: target, expectedRevision: catalog?.value?.revision } : { name: name.trim() }),
      resourceRefs: draft ?? [...saved, ...picked.map(item => item.ref)],
      ...(!direct.length ? {} : {
        disableDirect: direct.map(({ ref: { moduleId, ruleId } }) => ({ moduleId, ruleId })),
        sourceRevisions: Object.fromEntries(direct.map(({ ref, revision }) => [ref.moduleId, revision])),
      }),
    })
    if (!response.ok) { setBusy(false); setError(response.message ?? t('card.operationFailed')); return }
    await store.reloadModuleVariables(response.value.id)
    const status = t('refs.saved', { name: destination?.name || name || response.value.id })
    const warning = response.value.warning ?? (response.refreshError ? t('moduleSwitcher.notice.refreshFailed')
      : response.publication?.pending ? response.publication.error ?? t('publication.pending') : undefined)
    store.showNotice(warning ? 'error' : 'ok', warning ? `${status} · ${warning}` : status)
    props.onSaved?.()
    onClose()
  }
  return <DialogSurface title={title} closeLabel={t('rules.closePanel', { name: title })} initialFocusRef={selector}
    onClose={() => { if (!busy) onClose() }} footer={<>
      {(error || catalog?.error) && <p className={ui.statusBar} role="alert" data-kind="error">{error || catalog?.error}</p>}
      {rows && <span className={css.selection} role="status">{t('refs.selected', { count: picked.length })}</span>}
      <Button variant="outline" disabled={busy} onClick={onClose}>{t('common.cancel')}</Button>
      <Button variant="primary" disabled={!ready && !busy} aria-disabled={busy || undefined} onClick={() => void submit()}>
        {busy ? t('rules.saving') : target ? t('refs.save') : t('refs.create')}
      </Button>
    </>}>
    <fieldset className={`${css.body} ${css.composition}`} disabled={busy}>
      {rows && <>
        <label className={ui.configField}>{t('refs.target')}
          <select ref={selector} value={target} onChange={event => { setTarget(event.target.value); setError('') }}>
            <option value="">{t('moduleSwitcher.new')}</option>
            {targets.map(module => <option key={module.id} value={module.id}>{moduleLabel(module)}</option>)}
          </select>
        </label>
        {!target && <TextInput aria-label={t('moduleSwitcher.name.label')} placeholder={t('moduleSwitcher.name.label')}
          value={name} onChange={event => setName(event.target.value)} />}
      </>}
      {destination && !destination.enabled && <p>{t('capability.inactive')}</p>}
      {target && !catalog && <p role="status">{t('app.loading')}</p>}
      {options && (!target || catalog?.value) && (options.length ? <>
        <label className={css.check}><input type="checkbox" checked={disableDirect} onChange={event => setDisableDirect(event.target.checked)} />
          {t('refs.direct')}</label>
        <strong>{t('refs.choose')}</strong>
        {options.map(({ identity, ref, name }) => <label key={identity} className={css.check}>
          <input type="checkbox" checked={selected.has(identity)} onChange={event => {
            const next = new Set(selected)
            if (event.target.checked) next.add(identity)
            else next.delete(identity)
            setSelected(next)
          }} />
          <span>{name || ref.ruleId}<small>{ref.moduleId} / {ref.ruleId}</small></span>
        </label>)}
      </> : <p role="status">{t('refs.unavailable')}</p>)}
      {!rows && catalog?.value && <ReferenceEditor store={store} t={t} target={target} refs={draft ?? saved} edit={edit} />}
    </fieldset>
  </DialogSurface>
}
