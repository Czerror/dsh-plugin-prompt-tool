import { useId, useRef, useState, type ReactNode } from 'react'
import { FormField } from '../../ui/FormField.tsx'
import { Switch } from '../../ui/Switch.tsx'
import { Button } from '../../ui/Button.tsx'
import { IconAddOutlineRegular, IconClearListOutlineRegular, IconTrashOutlineRegular } from '../../ui/icons.tsx'
import { PublicationNotice } from '../../ui/PublicationNotice.tsx'
import { MenuSelect } from '../../ui/MenuSelect.tsx'
import type { ModuleVariableScope } from '../../../shared/module-variables.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { HintTooltip } from '../../ui/HintTooltip.tsx'
import { ConfirmDialog } from '../../ui/ConfirmDialog.tsx'
import { useAutosave } from '../../data/use-autosave.ts'
import { variableRow, type ModuleVariableSettingsPatch, type ModuleVariablesView, type VariableRow } from '../../data/module-variables.ts'
import { TextInput } from '../../ui/TextInput.tsx'
import css from './prompts.module.css'
import styles from '../../ui/controls.module.css'

export function TemplateVariablesModuleCard(props: {
  t: PromptToolTranslate
  variables: ModuleVariablesView
  discardVariables: () => Promise<void>
  onScopeChange: (scope: ModuleVariableScope) => void
  setTemplateVariables: (rows: VariableRow[]) => void
  setVariableSettings: (patch: ModuleVariableSettingsPatch) => void
  saveTemplateVariables: (action?: 'clear') => Promise<boolean>
  retryPublication: () => Promise<boolean>
  disabled?: boolean
}): ReactNode {
  const { t, variables } = props
  const { scope, rows, savedRows, issues, enabled, loading, saving, changed, publicationPending, error } = variables
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [reloadScope, setReloadScope] = useState<ModuleVariableScope>()
  const editorId = useId()
  const cardRef = useRef<HTMLElement>(null)
  const deleteRef = useRef<HTMLButtonElement>(null)
  const addRef = useRef<HTMLButtonElement>(null)
  const count = rows.length
  const disabled = props.disabled || loading || variables.conflict
  const title = t(scope === 'global' ? 'variables.globalTitle' : 'variables.title')
  const autosave = useAutosave(scope, () => {
    if (!disabled && !confirmingDelete && !publicationPending && (changed || saving)) void props.saveTemplateVariables()
  })
  const overrides = Object.keys(variables.values).filter(key => Object.hasOwn(variables.inherited, key))
  const inherited = Object.keys(variables.inherited).filter(key => !Object.hasOwn(variables.values, key))
  const focusRow = (row?: VariableRow) => requestAnimationFrame(() => {
    if (!row) addRef.current?.focus()
    else cardRef.current?.querySelector<HTMLInputElement>(`[data-variable-id="${row.id}"]`)?.focus()
  })
  const clearAll = async (): Promise<void> => {
    if (disabled) return
    if (!await props.saveTemplateVariables('clear')) throw new Error(t('variables.deleteFailed'))
    setConfirmingDelete(false)
    focusRow()
  }
  const update = (row: VariableRow) => props.setTemplateVariables(rows.map(item => item.id === row.id ? row : item))
  const remove = (index: number) => {
    const next = rows.filter((_, at) => at !== index)
    props.setTemplateVariables(next)
    autosave.commit(() => { void props.saveTemplateVariables() })
    focusRow(next[index] ?? next[index - 1])
  }
  const status = loading ? undefined : saving ? t('rules.saving')
    : changed ? t('capability.unsaved') : issues.size ? t('variables.localDraft') : t('capability.saved')
  return (
    <article ref={cardRef} className={styles.moduleEmbedded}
      onFocus={autosave.onFocus} onBlur={autosave.onBlur}
      onCompositionStart={autosave.onCompositionStart} onCompositionEnd={autosave.onCompositionEnd}>
      <header className={styles.moduleEmbeddedHeader}>
        <h4 className={styles.moduleEmbeddedTitle}>{title}</h4>
        <span className={styles.configMeta}>{t('variables.cardMeta', { count })}</span>
        <span className={styles.configMeta} role="status">{status}</span>
        <span className={css.variableHeader}>
          <MenuSelect value={scope} ariaLabel={t('form.section.scope')} compact
            options={[{ value: 'module', label: t('variables.scope.module') }, { value: 'global', label: t('variables.scope.global') }]}
            disabled={props.disabled || confirmingDelete} onChange={value => { autosave.flush(); props.onScopeChange(value as ModuleVariableScope) }} />
          {scope === 'module' && <HintTooltip label={enabled ? t('variables.toggleDisable') : t('variables.toggleEnable')}>
            <Switch label={t('variables.enableAria')} checked={enabled} disabled={disabled} onChange={value => {
              props.setVariableSettings({ enabled: value })
              void props.saveTemplateVariables()
            }} />
          </HintTooltip>}
          <span className={css.variableActions}>
            <Button ref={addRef} icon aria-label={t('variables.add')} data-action-hint="" disabled={disabled} onClick={() => {
              const row = variableRow()
              props.setTemplateVariables([...rows, row])
              focusRow(row)
            }}><IconAddOutlineRegular /></Button>
            {count > 0 && <Button ref={deleteRef} icon aria-label={t('variables.clearAll')} data-action-hint="" disabled={disabled} data-danger onClick={() => setConfirmingDelete(true)}><IconClearListOutlineRegular /></Button>}
          </span>
        </span>
      </header>
      {error && !publicationPending && <p role="alert" className={styles.configFieldError}>{error}</p>}
      {variables.conflict && <Button variant="outline" disabled={loading || saving} onClick={() => setReloadScope(scope)}>
        {t('variables.discardAndReload')}
      </Button>}
      <PublicationNotice publication={{ pending: publicationPending, error: publicationPending ? error : undefined }}
        pendingLabel={t('publication.pending')} retryLabel={t('publication.retry')} disabled={props.disabled}
        onRetry={() => { void props.retryPublication() }} />
      <div className={styles.moduleEmbeddedBody} data-hint-side>
        {scope === 'global' ? <p className={styles.configFieldHint}>{t('variables.globalHint')}</p> : <>
          <FormField label={t('variables.group')} hint={t('variables.groupHint')}>
            <TextInput value={variables.variableGroup} spellCheck={false} readOnly={disabled} placeholder="alpha,beta"
              onChange={event => props.setVariableSettings({ variableGroup: event.target.value })} />
          </FormField>
          {!enabled && <p className={styles.configFieldHint}>{t('variables.disabledHint')}</p>}
          {overrides.length > 0 && <p className={styles.configFieldHint}>{t('variables.overridden', { names: overrides.join(t('variables.nameSeparator')) })}</p>}
          {inherited.length > 0 && <p className={styles.configFieldHint}>{t('variables.inherited', { names: inherited.join(t('variables.nameSeparator')) })}</p>}
        </>}
        {loading && count === 0 ? (!error && <p className={styles.configFieldHint}>{t('variables.loading')}</p>)
          : count === 0 ? <p className={styles.configFieldHint}>{t('variables.empty')}</p>
            : <div className={css.variableList}>
              {rows.map((row, index) => {
                const { id, name, value } = row
                const saved = savedRows.get(id)?.name
                const issue = issues.get(id)
                const hint = issue === 'duplicate' ? t('variables.duplicateName')
                  : issue === 'unnamed' && (saved || value) ? t('variables.nameRequired') : undefined
                const hintId = `${editorId}-hint-${id}`
                const removeName = issue ? saved : name
                return <div key={id} className={css.variableRow}>
                  <TextInput data-variable-id={id} aria-label={t('variables.nameAria')} value={name} spellCheck={false}
                    placeholder={t('variables.namePlaceholder')} readOnly={disabled} aria-invalid={!!hint} aria-describedby={hint ? hintId : undefined}
                    onChange={e => update({ ...row, name: e.target.value })} />
                  <TextInput aria-label={t('variables.valueAria')} value={value} spellCheck={false} placeholder={t('variables.valuePlaceholder')}
                    readOnly={disabled} onChange={e => update({ ...row, value: e.target.value })} />
                  <Button icon data-action-hint="" data-danger disabled={disabled}
                    aria-label={removeName ? t('variables.removeAria', { name: removeName }) : t('variables.removeDraftAria', { index: index + 1 })}
                    onClick={() => remove(index)}><IconTrashOutlineRegular /></Button>
                  {hint && <span id={hintId} role="alert" className={styles.configFieldError}>{hint}</span>}
                </div>
              })}
            </div>}
      </div>
      {reloadScope === scope && variables.conflict && <ConfirmDialog title={t('card.reloadTitle', { name: title })} description={t('card.reloadDescription')}
        confirmLabel={t('variables.discardAndReload')} cancelLabel={t('card.cancel')}
        onConfirm={async () => { await props.discardVariables(); focusRow() }} onCancel={() => setReloadScope(undefined)} />}
      {confirmingDelete && <ConfirmDialog title={t(scope === 'global' ? 'variables.globalDeleteTitle' : 'variables.deleteTitle')} description={scope === 'global' ? t('variables.globalDeleteDescription') : t('variables.deleteDescription')}
        confirmLabel={t('variables.confirmClear')} cancelLabel={t('variables.cancel')} failureMessage={t('variables.deleteFailed')}
        returnFocusRef={deleteRef} onConfirm={clearAll} onCancel={() => setConfirmingDelete(false)} />}
    </article>
  )
}
