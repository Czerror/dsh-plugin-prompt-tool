import { useId, useRef, useState, type ReactNode } from 'react'
import { Button } from '../../ui/Button.tsx'
import { CanvasChoiceDialog } from '../../ui/CanvasChoice.tsx'
import type { PromptToolLocaleKey, PromptToolTranslate } from '../../locales.ts'
import css from '../../ui/CanvasChoice.module.css'
import styles from '../../ui/controls.module.css'
import type { PromptConfigTemplateEntry } from '../../prompt-tool-types.ts'

const TEMPLATE_LAYER_LABEL_KEYS: Record<string, PromptToolLocaleKey> = {
  'pre-step': 'templates.layer.pre-step',
  'system-section': 'templates.layer.system-section',
  'runtime-context': 'templates.layer.runtime-context',
  'agent-request': 'templates.layer.agent-request',
  'llm-stream': 'templates.layer.llm-stream',
  'tool-pipeline': 'templates.layer.tool-pipeline',
  'turn-stop': 'templates.layer.turn-stop',
  'subagent-start': 'templates.layer.subagent-start',
  'subagent-end': 'templates.layer.subagent-end',
}

function templateLabel(file: string, name: unknown, id: unknown): ReactNode {
  const title = String(name || id || file)
  const meta = [file, id].filter(item => item && item !== title).join(' · ')
  return <>
    <strong>{title}</strong>
    {meta && <small>{meta}</small>}
  </>
}

export function TemplatePicker(props: {
  t: PromptToolTranslate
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
  const layerTitle = (value: string): string => {
    const key = TEMPLATE_LAYER_LABEL_KEYS[value]
    return key === undefined ? value : t(key)
  }
  const visible = templates.filter(({ file, spec }) => {
    const layer = spec.layer ?? 'pre-step'
    return `${file} ${spec.name ?? ''} ${spec.id} ${layer} ${layerTitle(layer)}`.toLowerCase().includes(needle)
  })
  const toolsTitle = t('templates.group.tools')
  const visibleTools = toolTemplates.filter(({ file, spec }) =>
    `${file} ${spec.name ?? ''} ${spec.id ?? ''} ${toolsTitle}`.toLowerCase().includes(needle))
  const groups = new Map<string, PromptConfigTemplateEntry[]>()
  for (const template of visible) {
    const key = template.spec.layer ?? 'pre-step'
    const items = groups.get(key)
    if (items === undefined) groups.set(key, [template])
    else items.push(template)
  }

  return (
    <CanvasChoiceDialog t={t} title={t('templates.aria')} query={query} onQueryChange={setQuery} onClose={onClose}
      onAccept={() => {
        if (visible.length + visibleTools.length !== 1) return
        if (visible[0]) onPick(visible[0])
        else if (visibleTools[0]) onPickTool(visibleTools[0].spec)
      }}>
        {visible.length === 0 && visibleTools.length === 0 && <p role="status">{t('choice.noMatch')}</p>}
        {[...groups.entries()].map(([groupLayer, items]) => (
          <section key={groupLayer} className={`${css.group} ${styles.templateGroup}`} aria-labelledby={`${id}-${groupLayer}`}>
            <h3 id={`${id}-${groupLayer}`}>{layerTitle(groupLayer)}</h3>
            {items.map((template) => (
              <button key={template.file} type="button" className={styles.templateModalItem} onClick={() => onPick(template)}>
                {templateLabel(template.file, template.spec.name, template.spec.id)}
              </button>
            ))}
          </section>
        ))}
        {visibleTools.length > 0 && (
          <section className={`${css.group} ${styles.templateGroup}`} aria-labelledby={`${id}-tools`}>
            <h3 id={`${id}-tools`}>{toolsTitle}</h3>
            {visibleTools.map((template) => (
              <button key={template.file} type="button" className={styles.templateModalItem}
                onClick={() => onPickTool(template.spec)}>
                {templateLabel(template.file, template.spec.name, template.spec.id)}
              </button>
            ))}
          </section>
        )}
    </CanvasChoiceDialog>
  )
}

export interface TemplateTargetListEntry {
  id: string
  name?: string
}

const newModuleIdPreview = (templateId: string, existingIds: readonly string[]): string =>
  existingIds.includes(templateId) ? `${templateId}-2` : templateId

export function TemplateTargetPicker(props: {
  t: PromptToolTranslate
  template: PromptConfigTemplateEntry
  modules: readonly TemplateTargetListEntry[]
  existingIds: readonly string[]
  newModuleTemplate: string
  onPick: (moduleId: string, newlyCreated?: boolean) => void
  onCreate: () => Promise<string | undefined>
  onClose: () => void
}): ReactNode {
  const { t, modules, onPick, onCreate, onClose } = props
  const id = useId()
  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()
  const visible = modules.filter(module => `${module.name ?? ''} ${module.id}`.toLowerCase().includes(needle))
  const submitting = useRef(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const submitNew = async (): Promise<void> => {
    if (submitting.current) return
    submitting.current = true
    setBusy(true); setFailed(false)
    try {
      const created = await onCreate()
      if (created === undefined) { setFailed(true); return }
      onPick(created, true)
    } catch {
      setFailed(true)
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }
  const select = (moduleId: string): void => {
    if (!submitting.current) onPick(moduleId)
  }
  const { spec } = props.template
  return <CanvasChoiceDialog t={t} title={t('rules.create.title', { name: spec.name || spec.id })} query={query} onQueryChange={setQuery} onClose={onClose}
    onAccept={() => { if (visible.length === 1) select(visible[0]!.id) }}>
    <div className={`${css.group} ${styles.templateGroup}`}>
      {visible.length === 0 && <p role="status">{t(modules.length === 0 ? 'rules.create.none' : 'choice.noMatch')}</p>}
      {visible.map(module => <button key={module.id} type="button" className={`${styles.templateModalItem} ${styles.templateTarget}`} data-template-target={module.id}
        disabled={busy} onClick={() => select(module.id)}>
        <strong>{module.name || module.id}</strong>
        <span>{t('rules.create.insert')}</span>
        {module.name && module.name !== module.id && <small>{module.id}</small>}
      </button>)}
    </div>
    <section className={css.group} aria-labelledby={id} data-template-new-module>
      <h3 id={id}>{t('rules.create.new')}</h3>
      <p className={styles.configFieldHint}>{t('rules.create.newHint', { id: newModuleIdPreview(props.newModuleTemplate, props.existingIds) })}</p>
      {failed && <p role="alert" className={styles.confirmError}>{t('rules.create.failed')}</p>}
      <div className={styles.dialogFooter}>
        <Button variant="outline" onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant="primary" data-template-new-submit disabled={busy}
          aria-label={t('rules.create.submit')} title={t('rules.create.submit')}
          onClick={() => { void submitNew() }}>{t('rules.create.submit')}</Button>
      </div>
    </section>
  </CanvasChoiceDialog>
}
