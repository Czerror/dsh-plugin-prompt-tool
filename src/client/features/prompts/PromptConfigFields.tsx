import { useId, useRef, useState, type ReactNode } from 'react'
import { TextInput } from '../../ui/TextInput.tsx'
import { Button } from '../../ui/Button.tsx'
import type { PromptToolTranslate } from '../../locales.ts'
import styles from '../../ui/controls.module.css'
import css from './prompts.module.css'

export function VariablesEditor(props: { t: PromptToolTranslate; value: Record<string, string> | undefined; disabled?: boolean; onChange: (value: Record<string, string> | undefined) => void; onRemove?: (value: Record<string, string> | undefined) => void }): ReactNode {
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
