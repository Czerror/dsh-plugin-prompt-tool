import { cloneElement, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FocusEventHandler, type KeyboardEventHandler, type MouseEventHandler, type PointerEventHandler, type ReactElement, type ReactNode, type Ref } from 'react'
import { createPortal } from 'react-dom'
import css from './HintTooltip.module.css'
import { fitHintTooltipPosition, type HintTooltipPosition } from './hint-tooltip-position.ts'
import { shouldLockFocus } from './hint-tooltip-focus.ts'

const HOVER_DELAY_MS = 500

interface HintAnchorProps {
  ref?: Ref<HTMLElement>
  onPointerEnter?: PointerEventHandler
  onPointerOver?: PointerEventHandler
  onPointerOut?: PointerEventHandler
  onPointerMove?: PointerEventHandler
  onPointerLeave?: PointerEventHandler
  onPointerDown?: PointerEventHandler
  onClick?: MouseEventHandler
  onKeyDownCapture?: KeyboardEventHandler
  onFocus?: FocusEventHandler
  onBlur?: FocusEventHandler
  'aria-describedby'?: string
}

type HintProps = { children: ReactElement<HintAnchorProps> } & (
  | { label: string; delegated?: false }
  | { delegated: true; label?: never }
)

const HINT_SELECTOR = '[data-overflow-hint], [data-action-hint]'

function delegatedLabel(anchor: HTMLElement): string | undefined {
  if (!anchor.getClientRects().length) return
  if (anchor.dataset.actionHint !== undefined) return anchor.dataset.actionHint || anchor.ariaLabel || undefined
  const fields = anchor.childElementCount ? anchor.querySelectorAll<HTMLElement>('[data-hint-text]') : [anchor]
  for (const field of fields) {
    if (field.scrollWidth > field.clientWidth || field.scrollHeight > field.clientHeight || !field.getClientRects().length) {
      return anchor.dataset.overflowHint || field.textContent
    }
  }
}

export function HintTooltip(props: HintProps): ReactNode {
  const id = useId()
  const anchor = useRef<HTMLElement | null>(null)
  const bubble = useRef<HTMLSpanElement | null>(null)
  const showTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pointer = useRef({ x: 0, y: 0 })
  const pointerDownAt = useRef(0)
  const triggers = useRef({ hover: false, focus: false })
  const [position, setPosition] = useState<HintTooltipPosition | null>(null)
  const source: ReactElement<HintAnchorProps> = typeof props.children.type === 'string'
    ? props.children : <span>{props.children}</span>
  const childRef = source.props.ref
  const focusTarget = useRef<HTMLElement | null>(null)
  const hoverTarget = useRef<HTMLElement | null>(null)
  const delegated = props.delegated
  const [item, setItem] = useState<{ target: HTMLElement; label: string }>()
  const label = props.label ?? item?.label
  const delegatedTarget = position ? item?.target : undefined
  const mergedRef = useCallback((element: HTMLElement | null) => {
    anchor.current = element
    if (typeof childRef === 'function') {
      const cleanup = childRef(element)
      if (typeof cleanup === 'function') {
        return () => {
          anchor.current = null
          cleanup()
        }
      }
    } else if (childRef != null) childRef.current = element
  }, [childRef])
  const cancelShow = useCallback(() => {
    if (showTimer.current === null) return
    clearTimeout(showTimer.current)
    showTimer.current = null
  }, [])
  const cancelHide = useCallback(() => {
    if (hideTimer.current !== null) clearTimeout(hideTimer.current)
    hideTimer.current = null
  }, [])
  const dismiss = useCallback(() => {
    cancelShow()
    cancelHide()
    if (delegated) {
      triggers.current.focus = false
      setItem(undefined)
    }
    setPosition(null)
  }, [cancelShow, cancelHide, delegated])
  const hide = useCallback(() => {
    cancelHide()
    hideTimer.current = setTimeout(() => { if (!triggers.current.focus) dismiss() }, 160)
  }, [cancelHide, dismiss])
  const showAtFocus = useCallback(() => {
    const target = delegated ? focusTarget.current : anchor.current
    if (delegated && target) {
      const text = delegatedLabel(target)
      if (!text) return dismiss()
      setItem({ target, label: text })
    }
    const rect = target?.getBoundingClientRect()
    if (rect === undefined) return
    setPosition({ kind: 'focus', left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom })
  }, [delegated, dismiss])
  const scheduleHover = useCallback(() => {
    cancelShow()
    showTimer.current = setTimeout(() => {
      showTimer.current = null
      if (delegated) {
        const target = hoverTarget.current
        if (!target) return
        const text = delegatedLabel(target)
        if (!text) return
        setItem({ target, label: text })
      }
      setPosition({ kind: 'pointer', ...pointer.current })
    }, HOVER_DELAY_MS)
  }, [cancelShow, delegated])

  useEffect(() => () => { cancelShow(); cancelHide() }, [cancelShow, cancelHide])
  useEffect(() => {
    if (position === null) return
    const onEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopImmediatePropagation()
      dismiss()
    }
    document.addEventListener('keydown', onEscape, true)
    return () => document.removeEventListener('keydown', onEscape, true)
  }, [position !== null, dismiss])
  useEffect(() => {
    if (position?.kind !== 'focus') return
    const target = focusTarget.current
    const previous = target?.getAttribute('aria-describedby')
    if (target !== null) target.setAttribute('aria-describedby', [...new Set([...(previous ?? '').split(' '), id].filter(Boolean))].join(' '))
    const update = () => showAtFocus()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
      if (target !== null) {
        const remaining = (target.getAttribute('aria-describedby') ?? '').split(' ').filter((value) => value !== id && value.length > 0).join(' ')
        if (remaining) target.setAttribute('aria-describedby', remaining)
        else target.removeAttribute('aria-describedby')
      }
    }
  }, [position?.kind, showAtFocus, delegatedTarget])

  useEffect(() => {
    if (!delegatedTarget) return
    const check = () => {
      if (delegatedLabel(delegatedTarget) === label) return
      dismiss()
    }
    const resize = new ResizeObserver(check)
    const text = new MutationObserver(check)
    resize.observe(delegatedTarget)
    text.observe(delegatedTarget, { subtree: true, childList: true, characterData: true, attributeFilter: ['data-overflow-hint', 'data-action-hint', 'aria-label'] })
    return () => { resize.disconnect(); text.disconnect() }
  }, [delegatedTarget, label, dismiss])

  useLayoutEffect(() => {
    if (position === null || bubble.current === null) return
    const element = bubble.current
    const rect = element.getBoundingClientRect()
    const source = delegatedTarget ?? anchor.current
    const bounds = source?.closest<HTMLElement>('[data-hint-below], [data-hint-side], [role=group], [role=toolbar]')
    const box = bounds?.getBoundingClientRect()
    let placement = position
    if (bounds && box && source) {
      const target = source.getBoundingClientRect()
      if (bounds.hasAttribute('data-hint-side')) {
        placement = { kind: 'focus', sideY: (target.top + target.bottom) / 2, left: box.left, right: box.right, top: box.top, bottom: box.bottom }
      } else if (bounds.hasAttribute('data-hint-below')) {
        placement = { kind: 'focus', below: true, left: target.left, right: target.right, top: box.top, bottom: box.bottom }
      } else if (box.height <= 64) {
        placement = { kind: 'focus', left: box.left, right: box.right, top: box.top, bottom: box.bottom }
      }
    }
    const fitted = fitHintTooltipPosition(placement, rect, { width: window.innerWidth, height: window.innerHeight })
    element.style.left = `${fitted.left}px`
    element.style.top = `${fitted.top}px`
  }, [position, label, delegatedTarget])

  const enter: PointerEventHandler = event => {
    if (event.pointerType === 'touch') return
    if (delegated) {
      const target = event.target instanceof Element ? event.target.closest<HTMLElement>(HINT_SELECTOR) : null
      if (!target || !event.currentTarget.contains(target) || event.relatedTarget instanceof Node && target.contains(event.relatedTarget)) return
      hoverTarget.current = target
      if (!triggers.current.focus) dismiss()
    }
    triggers.current.hover = true
    cancelHide()
    pointer.current = { x: event.clientX, y: event.clientY }
    if (!triggers.current.focus) scheduleHover()
  }
  const leave = () => {
    triggers.current.hover = false
    hoverTarget.current = null
    cancelShow()
    if (!triggers.current.focus) hide()
  }
  const child = cloneElement(source, {
    ref: mergedRef,
    'aria-describedby': position === null || delegated
      ? source.props['aria-describedby']
      : [source.props['aria-describedby'], id].filter(Boolean).join(' '),
    onPointerEnter: (event) => {
      source.props.onPointerEnter?.(event)
      if (!delegated) enter(event)
    },
    onPointerOver: (event) => {
      source.props.onPointerOver?.(event)
      if (delegated) enter(event)
    },
    onPointerOut: (event) => {
      source.props.onPointerOut?.(event)
      if (!delegated || !hoverTarget.current || event.relatedTarget instanceof Node && hoverTarget.current.contains(event.relatedTarget)) return
      leave()
    },
    onPointerMove: (event) => {
      source.props.onPointerMove?.(event)
      if (event.pointerType === 'touch' || (delegated && !hoverTarget.current)) return
      pointer.current = { x: event.clientX, y: event.clientY }
      if (position?.kind === 'pointer') setPosition({ kind: 'pointer', ...pointer.current })
    },
    onPointerLeave: (event) => {
      source.props.onPointerLeave?.(event)
      if (!delegated) leave()
    },
    onKeyDownCapture: event => {
      source.props.onKeyDownCapture?.(event)
      if (event.key === 'Tab') pointerDownAt.current = 0
    },
    onPointerDown: (event) => {
      source.props.onPointerDown?.(event)
      pointerDownAt.current = Date.now()
      hoverTarget.current = null
      triggers.current.hover = false
      dismiss()
    },
    onClick: (event) => {
      source.props.onClick?.(event)
      if (!delegated || !(event.target instanceof HTMLElement) || !event.target.hasAttribute('data-hint-on-click')) return
      focusTarget.current = event.target
      triggers.current.focus = true
      showAtFocus()
    },
    onFocus: (event) => {
      source.props.onFocus?.(event)
      if (delegated && !event.target.matches(HINT_SELECTOR)) return
      if (event.target instanceof Node && !event.currentTarget.contains(event.target)) {
        triggers.current.focus = false
        cancelShow()
        setPosition(null)
        return
      }
      focusTarget.current = event.target instanceof HTMLElement ? event.target : null
      const keyboard = shouldLockFocus({ element: focusTarget.current ?? event.currentTarget, pointerDownAt: pointerDownAt.current, now: Date.now() })
      triggers.current.focus = keyboard
      cancelShow()
      if (triggers.current.focus) showAtFocus()
    },
    onBlur: (event) => {
      source.props.onBlur?.(event)
      focusTarget.current = null
      triggers.current.focus = false
      if (delegated || !triggers.current.hover) dismiss()
      if (triggers.current.hover) scheduleHover()
    },
  })
  const [heading, ...lines] = delegated && label ? label.split('\n') : []
  const tooltip = position !== null && label && typeof document !== 'undefined' && document.body !== null
    ? createPortal(<span ref={bubble} id={id} className={css.bubble} role="tooltip"
      onMouseEnter={cancelHide} onMouseLeave={hide}>
      {lines.length ? <>
        <span className={css.heading}>{heading}</span>
        <span className={css.detail}>{lines.join('\n')}</span>
      </> : label}
    </span>, document.body)
    : null
  return <>{child}{tooltip}</>
}
