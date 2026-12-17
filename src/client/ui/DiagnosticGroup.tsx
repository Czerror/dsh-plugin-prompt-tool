import { useId, useState, type ReactNode, type Ref } from 'react'
import { IconChevronDownOutlineRegular } from './icons.tsx'
import ui from './controls.module.css'
import css from './diagnostics.module.css'

export function DiagnosticGroup(props: {
  label: string
  meta?: ReactNode
  caption?: string
  hint?: string
  children: () => ReactNode
  open?: boolean
  onToggle?: () => void
  triggerRef?: Ref<HTMLButtonElement>
  level?: 'section' | 'group' | 'record'
}) {
  const [localOpen, setLocalOpen] = useState(false)
  const open = props.open ?? localOpen
  const id = useId()
  const level = props.level ?? 'section'
  return <div className={level === 'section' ? `${css.fold} ${ui.foldCard}` : css.fold} data-level={level}>
    <button type="button" ref={props.triggerRef} className={css.summary} aria-expanded={open}
      data-action-hint={props.hint} data-overflow-hint={props.caption ? `${props.label}\n${props.caption}` : ''}
      aria-controls={open ? id : undefined} onClick={props.onToggle ?? (() => setLocalOpen(!open))}>
      <IconChevronDownOutlineRegular className={ui.chevron} />
      <span className={css.label} data-hint-text>{props.label}
        {props.caption && <small className={css.caption} data-hint-text>{props.caption}</small>}
      </span>
      {props.meta !== undefined && <span className={css.meta} data-hint-text>{props.meta}</span>}
    </button>
    {open && <div id={id} className={`${css.content} ${ui.disclosureBody}`}>{props.children()}</div>}
  </div>
}
