import { useContext, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import clsx from 'clsx'
import type { PromptToolTranslate } from '../locales.ts'
import { AutoSaveSelection } from './AutoSaveSelection.ts'
import { Button } from './Button.tsx'
import { IconChevronDownOutlineRegular, IconCloseFillRegular } from './icons.tsx'
import { useAnchoredPopoverStyle } from './anchored-popover.ts'
import type { MenuSelectOption, MenuSelectProps } from './MenuSelect.tsx'
import { SearchInput } from './SearchInput.tsx'
import css from './CanvasChoice.module.css'

type CanvasChoiceProps = MenuSelectProps & { onOptionFocus?: (value?: string) => void }

export function CanvasChoiceDialog({ t, id, title, query, onQueryChange, onAccept, onClose, children, footer }: {
  t: PromptToolTranslate
  id?: string
  title: string
  query: string
  onQueryChange: (query: string) => void
  onAccept?: () => void
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
}): ReactNode {
  const titleId = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const pressedOutside = useRef(false)

  useLayoutEffect(() => {
    const node = dialog.current
    node?.showModal()
    search.current?.focus({ preventScroll: true })
    return () => { node?.close() }
  }, [])

  const outside = (node: HTMLDialogElement, x: number, y: number): boolean => {
    const rect = node.getBoundingClientRect()
    return x < rect.left || x > rect.right || y < rect.top || y > rect.bottom
  }
  return <dialog ref={dialog} id={id} className={css.dialog} aria-labelledby={titleId} {...{ closedby: 'any' }}
    onClose={event => { event.stopPropagation(); if (!event.currentTarget.open) onClose() }}
    onCancel={event => {
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
      event.stopPropagation()
      if (event.target === search.current && search.current.value) {
        event.preventDefault()
        onClose()
      }
    }}
    onPointerDown={event => {
      if (!('closedBy' in HTMLDialogElement.prototype)) {
        pressedOutside.current = event.button === 0 && outside(event.currentTarget, event.clientX, event.clientY)
      }
    }} onPointerCancel={() => { pressedOutside.current = false }} onPointerUp={event => {
      if (pressedOutside.current && outside(event.currentTarget, event.clientX, event.clientY)) onClose()
      pressedOutside.current = false
    }}>
    <header className={css.heading}>
      <h2 id={titleId}>{title}</h2>
      <Button icon aria-label={t('choice.close')} onClick={onClose}><IconCloseFillRegular /></Button>
    </header>
    <SearchInput ref={search} aria-label={t('choice.search')} placeholder={t('choice.search')} value={query}
      onChange={event => onQueryChange(event.currentTarget.value)} onKeyDown={event => {
        if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
        event.preventDefault()
        onAccept?.()
      }} />
    <div className={css.list}>{children}</div>
    {footer}
  </dialog>
}

function ChoiceOptions({ props, t, id, choose }: {
  props: CanvasChoiceProps; t: PromptToolTranslate; id: string; choose: (value: string) => void
}): ReactNode {
  const [query, setQuery] = useState('')
  const index = useMemo(() => props.options.map(option => ({
    option,
    keyword: `${option.label} ${option.value} ${option.group ?? ''}`.toLowerCase(),
  })), [props.options])
  const needle = query.trim().toLowerCase()
  const matched = needle ? index.filter(entry => entry.keyword.includes(needle)) : index
  const groups: Array<{ name: string | undefined; options: MenuSelectOption[] }> = []
  for (const { option } of matched) {
    const last = groups.at(-1)
    if (last && last.name === option.group) last.options.push(option)
    else groups.push({ name: option.group, options: [option] })
  }
  const select = (option: MenuSelectOption): void => {
    if (props.disabled || option.disabled) return
    choose(option.value)
  }

  return <>
    {props.options.length > 8 && <SearchInput aria-label={t('choice.search')} placeholder={t('choice.search')}
      aria-controls={id} value={query} onChange={event => setQuery(event.currentTarget.value)}
      onKeyDown={event => {
        if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
        event.preventDefault()
        if (matched.length === 1) select(matched[0]!.option)
      }} />}
    <div id={id} className={css.list} role="listbox" aria-label={props.ariaLabel} tabIndex={-1}>
      {groups.length === 0 && <p role="status">{t('choice.noMatch')}</p>}
      {groups.map(({ name, options }, position) => <div key={position} className={css.optionGroup} role={name ? 'group' : undefined}
        aria-labelledby={name ? `${id}-group-${position}` : undefined}>
        {name && <h3 id={`${id}-group-${position}`}>{name}</h3>}
        {options.map(option => <Button key={option.value} className={css.option} role="option" tabIndex={-1}
          onFocus={() => props.onOptionFocus?.(option.value)} onBlur={() => props.onOptionFocus?.()}
          aria-selected={props.value === option.value} disabled={props.disabled || option.disabled} onClick={() => select(option)}>
          {option.label}
          {props.value === option.value && <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16">
            <path d="M3 8l3 3 7-7" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>}
        </Button>)}
      </div>)}
    </div>
  </>
}

export function CanvasChoice({ t, ...props }: CanvasChoiceProps & { t: PromptToolTranslate }): ReactNode {
  const id = useId()
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const position = useAnchoredPopoverStyle({ open, anchorRef: trigger, panelRef: panel, gap: 4, align: props.align ?? 'start' })
  const ready = open && position !== null
  useLayoutEffect(() => {
    const list = panel.current
    if (!ready || !list) return
    if (trigger.current?.matches(':disabled')) {
      list.togglePopover(false)
      return
    }
    const current = list.querySelector<HTMLElement>('[aria-selected=true]:not(:disabled)')
    const first = list.querySelector<HTMLElement>('input') ?? current
      ?? list.querySelector<HTMLElement>('[role=option]:not(:disabled)') ?? list.querySelector<HTMLElement>('[role=listbox]')
    first?.focus({ preventScroll: true })
    current?.scrollIntoView({ block: 'nearest' })
  }, [ready, props.disabled])
  const commit = useContext(AutoSaveSelection)
  const selected = props.options.find(option => option.value === props.value)
  const display = selected?.label ?? (props.value || props.placeholder || t('choice.empty'))
  const showRadios = !open && !props.onOpen && props.options.length > 0 && props.options.length <= 4 && !props.options.some(option => option.group)
  const unknownId = !selected && (showRadios || props.value) ? `${id}-unknown` : undefined
  const choose = (value: string): void => {
    if (props.disabled || trigger.current?.matches(':disabled')) return
    if (open) {
      panel.current?.hidePopover()
      trigger.current?.focus({ preventScroll: true })
    }
    if (value === props.value) return
    props.onChange(value)
    if (commit) queueMicrotask(commit)
  }
  const attrs = {
    id: props.id, 'aria-label': props.ariaLabel,
    'aria-labelledby': props['aria-labelledby'], 'aria-invalid': props['aria-invalid'],
    'aria-describedby': [props['aria-describedby'], unknownId].filter(Boolean).join(' ') || undefined,
  }

  if (showRadios) {
    return <div {...attrs} role="radiogroup" aria-disabled={props.disabled} className={clsx(css.radios, props.className)}>
      {!selected && <span id={unknownId} className={css.unknown}>{display}</span>}
      {props.options.map(option => <label key={option.value} className={css.radio}>
        <input type="radio" name={id} value={option.value} checked={props.value === option.value}
          onFocus={() => props.onOptionFocus?.(option.value)} onBlur={() => props.onOptionFocus?.()}
          disabled={props.disabled || option.disabled} onChange={() => choose(option.value)} />
        <span>{option.label}</span>
      </label>)}
    </div>
  }

  const navigate = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) { event.stopPropagation(); return }
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.stopPropagation()
      if (event.key === 'Escape') event.preventDefault()
      event.currentTarget.hidePopover()
      trigger.current?.focus({ preventScroll: true })
      return
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
    if (event.target instanceof HTMLInputElement && (event.key === 'Home' || event.key === 'End')) return
    event.preventDefault()
    event.stopPropagation()
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=option]:not(:disabled)')]
    const search = event.currentTarget.querySelector('input')
    const at = items.findIndex(item => item === event.target)
    if (event.key === 'Home') items[0]?.focus()
    else if (event.key === 'End') items.at(-1)?.focus()
    else if (event.key === 'ArrowDown') (items[at + 1] ?? items[0])?.focus()
    else if (at === 0 && search) search.focus()
    else (items[at - 1] ?? items.at(-1))?.focus()
  }
  return <>
    <Button {...attrs} ref={trigger} variant="outline" size={props.compact ? 'sm' : 'md'} className={clsx(css.trigger, unknownId && css.legacyValue, props.className)}
      disabled={props.disabled} aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? id : undefined}
      popoverTarget={`${id}-panel`} onKeyDown={event => {
        if (event.nativeEvent.isComposing || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return
        event.preventDefault()
        event.stopPropagation()
        if (!open) event.currentTarget.click()
      }}>
      <span id={unknownId}>{display}</span><IconChevronDownOutlineRegular />
    </Button>
    <div ref={panel} id={`${id}-panel`} popover="auto" className={css.dropdown} style={position ?? { visibility: 'hidden' }}
      onToggle={event => {
        if (event.newState === 'open') props.onOpen?.()
        else props.onOptionFocus?.()
        setOpen(event.newState === 'open')
      }} onKeyDown={navigate}>
      {open && <ChoiceOptions props={props} t={t} id={id} choose={choose} />}
    </div>
  </>
}
