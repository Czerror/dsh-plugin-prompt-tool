import { useId, useLayoutEffect, useRef, type ReactNode } from 'react'
import type { useAutosave } from '../../data/use-autosave.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { Button } from '../../ui/Button.tsx'
import { IconCloseFillRegular } from '../../ui/icons.tsx'
import css from './instruction-file-inspector.module.css'

export function TextInspector(props: {
  t: PromptToolTranslate
  name: string
  detail: string
  count?: number
  onLeave?: () => void
  onClose: () => void
  suspendEscape?: boolean
  autosave?: ReturnType<typeof useAutosave>
  controls?: ReactNode
  children: ReactNode
}): ReactNode {
  const heading = useRef<HTMLHeadingElement>(null)
  const headingId = useId()
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }) }, [])
  const { t, name, autosave } = props
  return <aside className={css.inspector} aria-labelledby={headingId} data-instruction-inspector
    onFocus={autosave?.onFocus} onBlur={event => {
      if (props.onLeave && !event.currentTarget.contains(event.relatedTarget)) {
        event.stopPropagation()
        props.onLeave()
      } else autosave?.onBlur()
    }}
    onCompositionStart={autosave?.onCompositionStart} onCompositionEnd={autosave?.onCompositionEnd}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
        || !(event.target instanceof Node) || !event.currentTarget.contains(event.target) || props.suspendEscape) return
      event.preventDefault()
      event.stopPropagation()
      props.onClose()
    }}>
    <header className={css.header}>
      <span className={css.mark} aria-hidden="true">MD</span>
      <h3 id={headingId} ref={heading} tabIndex={-1}>{name}</h3>
      {props.count !== undefined && <span className={css.count}>{t('card.instructionLength', { count: props.count })}</span>}
      <Button icon aria-label={t('rules.closePanel', { name })} onClick={props.onClose}><IconCloseFillRegular /></Button>
      <div className={css.path}>{props.detail}</div>
    </header>
    {props.controls && <div className={css.controls}>{props.controls}</div>}
    {props.children}
  </aside>
}

export function InspectorText(props: {
  label: string
  text: string
  readOnly: boolean
  onChange: (text: string) => void
}): ReactNode {
  return <textarea className={css.text} aria-label={props.label} value={props.text}
    rows={props.text.length >= 8192 ? 100 : undefined} spellCheck={false} readOnly={props.readOnly}
    onChange={event => props.onChange(event.currentTarget.value)} />
}
