import { useId, useState, type ReactNode } from 'react'
import { Button } from '../../ui/Button.tsx'
import { CanvasChoiceDialog } from '../../ui/CanvasChoice.tsx'
import type { PromptToolTranslate } from '../../locales.ts'
import styles from '../../ui/controls.module.css'
import type { PromptConfigTemplateEntry } from '../../prompt-tool-types.ts'
import { LAYER_LABEL_KEYS, translateLabel } from './prompt-config-policy.ts'

export function TemplatePicker(props: {
  t: PromptToolTranslate
  title: string
  templates: PromptConfigTemplateEntry[]
  onPick: (entry: PromptConfigTemplateEntry) => void
  toolTemplates?: Array<{ file: string; spec: Record<string, unknown> }>
  onPickTool: (spec: Record<string, unknown>) => void
  onClose: () => void
}): ReactNode {
  const { t, templates, onPick, toolTemplates = [], onPickTool, onClose } = props
  const id = useId()
  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()
  const choice = (file: string, name: unknown, id: unknown, select: () => void) => {
    const title = String(name || id || file)
    const showFile = needle && file.toLowerCase().includes(needle) && !title.toLowerCase().includes(needle)
    const detail = showFile ? file : id && id !== title ? String(id) : undefined
    return <button key={file} type="button" className={styles.templateModalItem} title={title === file || detail === file ? undefined : file} aria-description={file} onClick={select}>
      <strong>{title}</strong>
      {detail && <small>{detail}</small>}
    </button>
  }
  const layerTitle = (value: string) => translateLabel(t, LAYER_LABEL_KEYS, value)
  const visible = templates.filter(({ file, spec }) => {
    const layer = spec.layer ?? 'pre-step'
    return `${file} ${spec.name ?? ''} ${spec.id} ${layer} ${layerTitle(layer)}`.toLowerCase().includes(needle)
  })
  const visibleTools = toolTemplates.filter(({ file, spec }) =>
    `${file} ${spec.name ?? ''} ${spec.id ?? ''} ${props.title}`.toLowerCase().includes(needle))
  const groups = new Map<string, PromptConfigTemplateEntry[]>()
  for (const template of visible) {
    const key = template.spec.layer ?? 'pre-step'
    const items = groups.get(key)
    if (items === undefined) groups.set(key, [template])
    else items.push(template)
  }

  return (
    <CanvasChoiceDialog t={t} title={props.title} query={query} onQueryChange={setQuery} onClose={onClose}
      onAccept={() => {
        if (visible.length + visibleTools.length !== 1) return
        if (visible[0]) onPick(visible[0])
        else if (visibleTools[0]) onPickTool(visibleTools[0].spec)
      }}>
        {visible.length === 0 && visibleTools.length === 0 && <p role="status">{t('choice.noMatch')}</p>}
        {[...groups.entries()].map(([groupLayer, items]) => (
          <section key={groupLayer} className={styles.templateGroup} aria-labelledby={`${id}-${groupLayer}`}>
            <h3 id={`${id}-${groupLayer}`}>{layerTitle(groupLayer)}</h3>
            {items.map(template => choice(template.file, template.spec.name, template.spec.id, () => onPick(template)))}
          </section>
        ))}
        {visibleTools.length > 0 && (
          <div className={styles.templateGroup}>
            {visibleTools.map(({ file, spec }) => choice(file, spec.name, spec.id, () => onPickTool(spec)))}
          </div>
        )}
    </CanvasChoiceDialog>
  )
}

export interface TemplateTargetListEntry {
  id: string
  name?: string
  enabled?: boolean
  ruleEngineDisabled?: boolean
}

export function TemplateTargetPicker(props: {
  t: PromptToolTranslate
  template: PromptConfigTemplateEntry
  modules: readonly TemplateTargetListEntry[]
  onPick: (moduleId: string, newlyCreated?: boolean) => void
  onCreate: () => Promise<string | undefined>
  onClose: () => void
}): ReactNode {
  const { t, modules, onPick, onCreate, onClose } = props
  const id = useId()
  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()
  const visible = modules.filter(module => `${module.name ?? ''} ${module.id}`.toLowerCase().includes(needle))
  const [creating, setCreating] = useState<'idle' | 'busy' | 'failed'>('idle')
  const busy = creating === 'busy'
  const submitNew = async (): Promise<void> => {
    setCreating('busy')
    const created = await onCreate()
    if (created === undefined) setCreating('failed')
    else onPick(created, true)
  }
  const { spec } = props.template
  const needsUnlockTools = spec.then.some(({ kind, discovery }) => kind === 'tool-visibility'
    && discovery !== null && typeof discovery === 'object' && 'kind' in discovery && discovery.kind === 'tools')
  const footer = <section className={styles.templateCreate} aria-labelledby={id} data-template-new-module>
    <div>
      <h3 id={id}>{t('rules.create.new')}</h3>
      <p className={styles.configFieldHint}>{t('rules.create.newHint')}</p>
    </div>
    <div className={styles.templateCreateButtons}>
      <Button variant="outline" onClick={onClose}>{t('common.cancel')}</Button>
      <Button variant="primary" data-template-new-submit disabled={busy}
        onClick={() => { void submitNew() }}>{t('rules.create.submit')}</Button>
    </div>
    {creating === 'failed' && <p role="alert" className={styles.confirmError}>{t('rules.create.failed')}</p>}
  </section>
  return <CanvasChoiceDialog t={t} title={t('rules.create.title', { name: spec.name || spec.id })} query={query} onQueryChange={setQuery} onClose={onClose} footer={footer}
    onAccept={() => { if (!busy && visible.length === 1) onPick(visible[0]!.id) }}>
    <div className={styles.templateGroup}>
      {needsUnlockTools && <p className={styles.configFieldHint}>{t('rules.create.unlockToolsHint')}</p>}
      {visible.length === 0 && <p role="status">{t(modules.length === 0 ? 'rules.create.none' : 'choice.noMatch')}</p>}
      {visible.map(module => <button key={module.id} type="button" className={`${styles.templateModalItem} ${styles.templateTarget}`} data-template-target={module.id}
        disabled={busy} onClick={() => onPick(module.id)}>
        <strong>{module.name || module.id}</strong>
        <span>{t('rules.create.insert')}</span>
        {module.name && module.name !== module.id && <small>{module.id}</small>}
      </button>)}
    </div>
  </CanvasChoiceDialog>
}
