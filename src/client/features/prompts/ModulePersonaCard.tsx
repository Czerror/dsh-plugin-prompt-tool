import type { ReactNode } from 'react'
import type { RuleAction } from '../../../shared/rules.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { FormField } from '../../ui/FormField.tsx'
import { MenuSelect } from '../../ui/MenuSelect.tsx'
import styles from '../../ui/controls.module.css'
import css from './rules.module.css'

export function ModulePersonaCard(props: { t: PromptToolTranslate; action: RuleAction; disabled?: boolean; onChange: (action: RuleAction) => void }): ReactNode {
  const { t, action, disabled } = props
  const patch = (field: string, value: string | number | boolean | undefined): void => {
    const next = { ...action }
    if (value === undefined) delete next[field]
    else next[field] = value
    props.onChange(next)
  }
  return <div className={css.inspectorFields} data-persona-action={action.id}>
    <div className={css.personaGroup}>
      <FormField className={css.fieldRow} label={t('persona.identity.label')} hintMode="tooltip" hint={t('persona.identity.hint')}>
        <MenuSelect compact ariaLabel={t('persona.identity.label')} disabled={disabled} value={String(action.stripDefaultIdentity ?? '')}
          options={[{ value: '', label: t('persona.identity.keep') }, { value: 'preset', label: t('persona.identity.preset') }, { value: 'harness', label: t('persona.identity.harness') }]}
          onChange={value => patch('stripDefaultIdentity', value || undefined)} />
      </FormField>
      <FormField className={css.fieldRow} label={t('persona.audience')}>
        <MenuSelect compact ariaLabel={t('persona.audience')} disabled={disabled} value={String(action.audience ?? '')}
          options={[{ value: '', label: t('persona.all') }, { value: 'main', label: t('persona.main') }, { value: 'subagent', label: t('persona.subagent') }]}
          onChange={value => patch('audience', value || undefined)} />
      </FormField>
    </div>
    <div className={css.personaGroup}>
      {(['prefix', 'suffix'] as const).map(field => <div key={field} className={styles.configFieldStack}>
        <FormField className={css.fieldRow} label={t(`persona.${field}.label`)} hintMode="tooltip" hint={t('persona.inheritanceHint')}>
          <MenuSelect compact ariaLabel={t(`persona.${field}.aria`)} disabled={disabled}
            value={action[field] === undefined ? 'inherit' : 'custom'}
            options={[{ value: 'inherit', label: t('persona.inherit') }, { value: 'custom', label: t('persona.custom') }]}
            onChange={value => patch(field, value === 'inherit' ? undefined : '')} />
        </FormField>
        {action[field] !== undefined && <textarea className={styles.configTextarea} aria-label={t(`persona.${field}.aria`)}
          aria-description={t('persona.inheritanceHint')} spellCheck={false} readOnly={disabled}
          value={String(action[field])} onChange={event => patch(field, event.target.value)} />}
      </div>)}
    </div>
    <div className={css.personaGroup}>
      {(['complete', 'includeRuntimeContext'] as const).map(field => {
        const key = field === 'complete' ? 'complete' : 'runtimeContext'
        return <FormField key={field} className={css.fieldRow} hintMode="tooltip" label={t(`persona.${key}.label`)} hint={t(`persona.${key}.hint`)}>
          <MenuSelect compact ariaLabel={t(`persona.${key}.label`)} disabled={disabled}
            value={action[field] === undefined ? 'inherit' : String(action[field])}
            options={[{ value: 'inherit', label: t('persona.inherit') }, { value: 'true', label: t('persona.on') }, { value: 'false', label: t('persona.off') }]}
            onChange={value => patch(field, value === 'inherit' ? undefined : value === 'true')} />
        </FormField>
      })}
    </div>
  </div>
}
