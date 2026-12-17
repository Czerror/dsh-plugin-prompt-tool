import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { HintTooltip } from './HintTooltip.tsx'
import { IconCloseFillRegular } from './icons.tsx'
import styles from './controls.module.css'

type TagInputBaseProps = {
  id?: string
  label: string
  inlineLabel?: string
  hint?: string
  error?: string
  placeholder: string
  removeLabel: (tag: string) => string
  disabled?: boolean
  hintMode?: 'inline' | 'tooltip'
  onCommit?: () => void
}
type StringTagInputProps = TagInputBaseProps & { value: string; onChange: (value: string) => void }
type ArrayTagInputProps = TagInputBaseProps & { compactList?: boolean; value: string[]; onChange: (value: string[]) => void }
type TagInputProps = StringTagInputProps | ArrayTagInputProps

function isStringInput(props: TagInputProps): props is StringTagInputProps {
  return typeof props.value === 'string'
}

export function TagInput(props: StringTagInputProps): ReactNode
export function TagInput(props: ArrayTagInputProps): ReactNode
export function TagInput(props: TagInputProps): ReactNode {
  const { label, hint, hintMode, value, placeholder, removeLabel, disabled, onCommit } = props
  const generatedId = useId()
  const id = props.id ?? generatedId
  const [draft, setDraft] = useState('')
  const composing = useRef(false)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const focusAfterRemoval = useRef<number>(undefined)
  useLayoutEffect(() => {
    const index = focusAfterRemoval.current
    if (index === undefined) return
    focusAfterRemoval.current = undefined
    const buttons = list.current?.querySelectorAll('button')
    const target = buttons?.[Math.min(index, buttons.length - 1)] ?? input.current
    target?.focus()
  }, [value])

  const tags = typeof value === 'string' ? value.split(',').map((tag) => tag.trim()).filter((tag) => tag.length > 0) : value

  const change = (next: string[]) => {
    if (isStringInput(props)) props.onChange(next.join(', '))
    else props.onChange(next)
    onCommit?.()
  }

  const withDraft = () => {
    const next = typeof value === 'string' ? draft.trim() : draft
    return next.trim().length === 0 || tags.includes(next) ? tags : [...tags, next]
  }

  const commitDraft = () => {
    if (disabled || composing.current) return
    const next = withDraft()
    setDraft('')
    if (next !== tags) change(next)
  }

  const remove = (tag: string) => {
    if (disabled) return
    change(withDraft().filter((item) => item !== tag))
    setDraft('')
  }

  const compactList = !isStringInput(props) && props.compactList
  const editor = <input
    ref={input}
    id={id}
    data-action-hint={props.inlineLabel && hintMode === 'tooltip' && !props.error ? hint : undefined}
    className={styles.tagInputField}
    value={draft}
    aria-label={label}
    aria-invalid={props.error ? true : undefined}
    aria-describedby={props.error ? `${id}-error` : undefined}
    placeholder={compactList || tags.length === 0 || props.inlineLabel ? placeholder : undefined}
    disabled={disabled}
    spellCheck={false}
    onCompositionStart={() => { composing.current = true }}
    onCompositionEnd={() => { composing.current = false }}
    onChange={(event) => setDraft(event.target.value)}
    onKeyDown={(event) => {
      if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return
      if (event.key === 'Enter' || (typeof value === 'string' && event.key === ',')) {
        event.preventDefault()
        commitDraft()
      } else if (!compactList && event.key === 'Backspace' && draft.length === 0 && tags.length > 0) {
        remove(tags[tags.length - 1]!)
      }
    }}
    onBlur={commitDraft}
  />
  const chips = tags.map((tag, index) => (
    <span key={`${index}-${tag}`} className={styles.tagChip}>
      <span className={styles.tagChipText}>{tag}</span>
      {!disabled && (
        <button type="button" className={styles.tagChipRemove} aria-label={removeLabel(tag)}
          data-action-hint={compactList && hint ? `${removeLabel(tag)}\n${hint}` : compactList || props.inlineLabel ? '' : undefined}
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            if (compactList && event.detail === 0) focusAfterRemoval.current = index
            remove(tag)
            if (props.inlineLabel && event.detail === 0) input.current?.focus()
          }}><IconCloseFillRegular /></button>
      )}
    </span>
  ))
  if (compactList) return <div ref={list} className={styles.tagList} data-hint-side data-disabled={disabled ? '' : undefined}>{editor}{chips}</div>
  const control = <div className={styles.tagInput} data-disabled={disabled ? '' : undefined}>{chips}{editor}</div>
  const field = (
    <div className={props.inlineLabel ? styles.inlineTags : styles.settingRowStack}>
      <span className={styles.settingCopy}><label htmlFor={id}><strong>{props.inlineLabel ?? label}</strong></label>{hint && hintMode !== 'tooltip' && <small>{hint}</small>}</span>
      {hint && hintMode === 'tooltip' && !props.inlineLabel ? <HintTooltip label={hint}>{control}</HintTooltip> : control}
      {props.error && <small id={`${id}-error`} className={styles.configFieldError} role="alert">{props.error}</small>}
    </div>
  )
  return (
    <div className={styles.rowGroup}>
      {field}
    </div>
  )
}
