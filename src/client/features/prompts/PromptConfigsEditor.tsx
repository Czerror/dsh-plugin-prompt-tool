import { useId, useRef, useState, type ReactNode } from 'react'
import { Switch } from '../../ui/Switch.tsx'
import { Button } from '../../ui/Button.tsx'
import { PublicationNotice } from '../../ui/PublicationNotice.tsx'
import { MenuSelect } from '../../ui/MenuSelect.tsx'
import type { ModuleVariableScope } from '../../../shared/module-variables.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { HintTooltip } from '../../ui/HintTooltip.tsx'
import { ConfirmDialog } from '../../ui/ConfirmDialog.tsx'
import { useAutosave } from '../../data/use-autosave.ts'
import { TextInput } from '../../ui/TextInput.tsx'
import css from './prompts.module.css'
import styles from '../../ui/controls.module.css'

export function TemplateVariablesModuleCard(props: {
  t: PromptToolTranslate
  scope: ModuleVariableScope
  onScopeChange: (scope: ModuleVariableScope) => void
  inheritedVariables: Record<string, string>
  loading: boolean
  error?: string
  templateVariables: Record<string, string>
  setTemplateVariables: (value: Record<string, string>) => void
  templateVariablesEnabled: boolean
  setTemplateVariablesEnabled: (value: boolean) => void
  saveTemplateVariables: (next?: Record<string, string>, enabled?: boolean) => Promise<boolean | void>
  publicationPending?: boolean
  retryPublication?: () => Promise<boolean>
  disabled?: boolean
}): ReactNode {
  const t = props.t
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const cardRef = useRef<HTMLElement>(null)
  const deleteRef = useRef<HTMLButtonElement>(null)
  const count = Object.keys(props.templateVariables).length
  const disabled = props.disabled || props.loading
  const autosave = useAutosave(props.scope, () => {
    if (!disabled && !confirmingDelete && !props.publicationPending && Object.keys(props.templateVariables).every(key => key.trim().length > 0)) void props.saveTemplateVariables()
  })
  const overrides = Object.keys(props.templateVariables).filter(key => Object.hasOwn(props.inheritedVariables, key))
  const inherited = Object.keys(props.inheritedVariables).filter(key => !Object.hasOwn(props.templateVariables, key))
  const enabled = props.templateVariablesEnabled
  const addRef = useRef<HTMLButtonElement>(null)
  const clearAll = async (): Promise<void> => {
    if (disabled) return
    if (await props.saveTemplateVariables({}) === false) throw new Error(t('variables.deleteFailed'))
    setConfirmingDelete(false)
    requestAnimationFrame(() => addRef.current?.focus())
  }
  return (
    <article ref={cardRef} className={styles.moduleEmbedded}
      onFocus={autosave.onFocus} onBlur={autosave.onBlur}
      onCompositionStart={autosave.onCompositionStart} onCompositionEnd={autosave.onCompositionEnd}>
      <header className={styles.moduleEmbeddedHeader}>
        <h4 className={styles.moduleEmbeddedTitle}>{t('variables.title')}</h4>
        <span className={styles.configMeta}>{t('variables.cardMeta', { count })}</span>
        <span className={styles.configHeaderActions}>
          <MenuSelect value={props.scope} ariaLabel={t('form.section.scope')} compact
            options={[{ value: 'module', label: t('variables.scope.module') }, { value: 'global', label: t('variables.scope.global') }]}
            disabled={props.disabled || confirmingDelete} onChange={value => { autosave.flush(); props.onScopeChange(value as ModuleVariableScope) }} />
          {props.scope === 'module' && <HintTooltip label={enabled ? t('variables.toggleDisable') : t('variables.toggleEnable')}>
            <Switch label={t('variables.enableAria')} checked={enabled} disabled={disabled} onChange={(value) => {
              if (disabled) return
              props.setTemplateVariablesEnabled(value)
              void props.saveTemplateVariables(undefined, value)
            }} />
          </HintTooltip>}
          <span className={styles.configActions}>
            {count === 0 && <Button ref={addRef} shape="pill" variant="outline" disabled={disabled} onClick={() => {
              if (disabled) return
              props.setTemplateVariables({ '': '' })
              requestAnimationFrame(() => cardRef.current?.querySelector<HTMLInputElement>('input')?.focus())
            }}>{t('variables.add')}</Button>}
            {count > 0 && <Button ref={deleteRef} shape="pill" variant="outline" disabled={disabled} data-danger onClick={() => setConfirmingDelete(true)}>{t('variables.delete')}</Button>}
          </span>
        </span>
      </header>
      {props.error && !props.publicationPending && <p role="alert" className={styles.configFieldHint}>{props.error}</p>}
      <PublicationNotice publication={{ pending: props.publicationPending === true, error: props.publicationPending ? props.error : undefined }}
        pendingLabel={t('publication.pending')} retryLabel={t('workspace.retry')} disabled={props.disabled}
        onRetry={props.retryPublication === undefined ? undefined : () => { void props.retryPublication?.() }} />
      <div className={styles.moduleEmbeddedBody}>
        {props.scope === 'global' ? <p className={styles.configFieldHint}>{t('variables.globalHint')}</p> : <>
          {!enabled && <p className={styles.configFieldHint}>{t('variables.disabledHint')}</p>}
          {overrides.length > 0 && <p className={styles.configFieldHint}>{t('variables.overridden', { names: overrides.join(t('variables.nameSeparator')) })}</p>}
          {inherited.length > 0 && <p className={styles.configFieldHint}>{t('variables.inherited', { names: inherited.join(t('variables.nameSeparator')) })}</p>}
        </>}
        {props.loading && count === 0 ? (!props.error && <p className={styles.configFieldHint}>{t('variables.loading')}</p>)
          : count === 0 ? <p className={styles.configFieldHint}>{t('variables.empty')}</p>
            : <VariablesEditor key={props.scope} t={t} value={props.templateVariables} disabled={disabled}
              onChange={(next) => { if (!disabled) props.setTemplateVariables(next ?? {}) }}
              onRemove={(next) => {
                if (disabled) return
                const values = next ?? {}
                props.setTemplateVariables(values)
                autosave.commit(() => { void props.saveTemplateVariables(values) })
              }} />}
      </div>
      {confirmingDelete && <ConfirmDialog title={t('variables.deleteTitle')} description={props.scope === 'global' ? t('variables.globalDeleteDescription') : t('variables.deleteDescription')}
        confirmLabel={t('variables.confirmClear')} cancelLabel={t('variables.cancel')} failureMessage={t('variables.deleteFailed')}
        returnFocusRef={deleteRef} onConfirm={clearAll} onCancel={() => setConfirmingDelete(false)} />}
    </article>
  )
}

function VariablesEditor(props: { t: PromptToolTranslate; value: Record<string, string> | undefined; disabled?: boolean; onChange: (value: Record<string, string> | undefined) => void; onRemove?: (value: Record<string, string> | undefined) => void }): ReactNode {
  const t = props.t
  const values = props.value ?? {}
  const duplicateErrorId = useId()
  const [duplicate, setDuplicate] = useState<{ key: string; text: string }>()
  const order = useRef(Object.keys(values))
  order.current = [...order.current.filter(key => Object.hasOwn(values, key)), ...Object.keys(values).filter(key => !order.current.includes(key))]
  const entries = order.current.map((key): [string, string] => [key, values[key]!])
  const commit = (next: Array<[string, string]>, update = props.onChange) => {
    order.current = [...new Set(next.map(([key]) => key))]
    update(next.length > 0 ? Object.fromEntries(next) : undefined)
  }
  const setEntry = (index: number, key: string, value: string) => {
    const previous = entries[index]![0]
    if (key !== previous && Object.hasOwn(values, key)) {
      setDuplicate({ key: previous, text: key })
      return
    }
    setDuplicate(undefined)
    commit(entries.map((entry, at): [string, string] => at === index ? [key, value] : entry))
  }
  return (
    <span className={styles.configFieldStack}>
      <span className={css.variableHeader}>
        <Button shape="pill" variant="outline" size="md" disabled={props.disabled || entries.some(([key]) => key.trim() === '')}
          onClick={() => commit([...entries, ['', '']])}>{t('variables.add')}</Button>
      </span>
      {entries.map(([key, value], index) => (
        <span key={index} className={styles.variableRow}>
          <TextInput aria-label={t('variables.nameAria')} value={duplicate?.key === key ? duplicate.text : key} spellCheck={false} placeholder={t('variables.namePlaceholder')} readOnly={props.disabled}
            aria-invalid={duplicate?.key === key} aria-describedby={duplicate?.key === key ? duplicateErrorId : undefined}
            onChange={(e) => setEntry(index, e.target.value, value)} />
          <TextInput aria-label={t('variables.valueAria')} value={value} spellCheck={false} placeholder={t('variables.valuePlaceholder')} readOnly={props.disabled}
            onChange={(e) => commit(entries.map((entry, at): [string, string] => at === index ? [key, e.target.value] : entry))} />
          <Button shape="pill" variant="outline" size="md" data-danger aria-label={t('variables.removeAria', { name: key || index })} disabled={props.disabled}
            onClick={() => { if (duplicate?.key === key) setDuplicate(undefined); commit(entries.filter((_, at) => at !== index), props.onRemove) }}>{t('variables.delete')}</Button>
        </span>
      ))}
      {duplicate !== undefined && Object.hasOwn(values, duplicate.key) &&
        <span id={duplicateErrorId} role="alert" className={styles.configFieldHint}>{t('variables.duplicateName')}</span>}
    </span>
  )
}
