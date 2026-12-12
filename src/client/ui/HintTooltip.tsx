import { cloneElement, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FocusEventHandler, type MouseEventHandler, type PointerEventHandler, type ReactElement, type ReactNode, type Ref } from 'react'
import { createPortal } from 'react-dom'
import css from './HintTooltip.module.css'
import { fitHintTooltipPosition, type HintTooltipPosition } from './hint-tooltip-position.ts'
import { shouldLockFocus } from './hint-tooltip-focus.ts'

const HOVER_DELAY_MS = 500

interface HintAnchorProps {
  ref?: Ref<HTMLElement>
  onMouseEnter?: MouseEventHandler
  onMouseOver?: MouseEventHandler
  onMouseOut?: MouseEventHandler
  onMouseMove?: MouseEventHandler
  onMouseLeave?: MouseEventHandler
  onPointerDown?: PointerEventHandler
  onFocus?: FocusEventHandler
  onBlur?: FocusEventHandler
  'aria-describedby'?: string
}

type HintProps = { children: ReactElement<HintAnchorProps> } & (
  | { label: string; overflow?: false }
  | { overflow: true; label?: never }
)

function overflowLabel(anchor: HTMLElement): string | undefined {
  if (!anchor.getClientRects().length) return
  const fields = anchor.querySelectorAll<HTMLElement>('[data-hint-text]')
  for (const field of fields) {
    if (field.scrollWidth > field.clientWidth || !field.getClientRects().length) {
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
  const overflow = props.overflow
  const [item, setItem] = useState<{ target: HTMLElement; label: string }>()
  const label = props.label ?? item?.label
  const overflowTarget = position ? item?.target : undefined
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
  const hide = useCallback(() => {
    cancelHide()
    hideTimer.current = setTimeout(() => { if (!triggers.current.focus) setPosition(null) }, 160)
  }, [cancelHide])
  const showAtFocus = useCallback(() => {
    const target = overflow ? focusTarget.current : anchor.current
    if (overflow && target) {
      const text = overflowLabel(target)
      if (!text) {
        triggers.current.focus = false
        setPosition(null)
        return
      }
      setItem({ target, label: text })
    }
    const rect = target?.getBoundingClientRect()
    if (rect === undefined) return
    setPosition({ kind: 'focus', left: rect.left, right: rect.right, centerY: rect.top + rect.height / 2 })
  }, [overflow])
  const scheduleHover = useCallback(() => {
    cancelShow()
    showTimer.current = setTimeout(() => {
      showTimer.current = null
      if (overflow) {
        const target = hoverTarget.current
        if (!target) return
        const text = overflowLabel(target)
        if (!text) return
        setItem({ target, label: text })
      }
      setPosition({ kind: 'pointer', ...pointer.current })
    }, HOVER_DELAY_MS)
  }, [cancelShow, overflow])

  useEffect(() => () => { cancelShow(); cancelHide() }, [cancelShow, cancelHide])
  useEffect(() => {
    if (position === null) return
    const dismiss = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopImmediatePropagation()
      cancelShow()
      cancelHide()
      setPosition(null)
    }
    document.addEventListener('keydown', dismiss, true)
    return () => document.removeEventListener('keydown', dismiss, true)
  }, [position !== null, cancelShow, cancelHide])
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
  }, [position?.kind, showAtFocus, overflowTarget])

  useEffect(() => {
    if (!overflowTarget) return
    const check = () => {
      if (overflowLabel(overflowTarget) === label) return
      triggers.current.focus = false
      setPosition(null)
    }
    const resize = new ResizeObserver(check)
    const text = new MutationObserver(check)
    resize.observe(overflowTarget)
    text.observe(overflowTarget, { subtree: true, childList: true, characterData: true, attributeFilter: ['data-overflow-hint'] })
    return () => { resize.disconnect(); text.disconnect() }
  }, [overflowTarget, label])

  useLayoutEffect(() => {
    if (position === null || bubble.current === null) return
    const element = bubble.current
    const rect = element.getBoundingClientRect()
    const fitted = fitHintTooltipPosition(position, rect, { width: window.innerWidth, height: window.innerHeight })
    element.style.left = `${fitted.left}px`
    element.style.top = `${fitted.top}px`
  }, [position, label])

  const enter: MouseEventHandler = event => {
    if (overflow) {
      const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-overflow-hint]') : null
      if (!target || !event.currentTarget.contains(target) || event.relatedTarget instanceof Node && target.contains(event.relatedTarget)) return
      hoverTarget.current = target
      if (!triggers.current.focus) setPosition(null)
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
    'aria-describedby': position === null || overflow
      ? source.props['aria-describedby']
      : [source.props['aria-describedby'], id].filter(Boolean).join(' '),
    onMouseEnter: (event) => {
      source.props.onMouseEnter?.(event)
      if (!overflow) enter(event)
    },
    onMouseOver: (event) => {
      source.props.onMouseOver?.(event)
      if (overflow) enter(event)
    },
    onMouseOut: (event) => {
      source.props.onMouseOut?.(event)
      if (!overflow || !hoverTarget.current || event.relatedTarget instanceof Node && hoverTarget.current.contains(event.relatedTarget)) return
      leave()
    },
    onMouseMove: (event) => {
      source.props.onMouseMove?.(event)
      if (overflow && !hoverTarget.current) return
      pointer.current = { x: event.clientX, y: event.clientY }
      if (position?.kind === 'pointer') setPosition({ kind: 'pointer', ...pointer.current })
    },
    onMouseLeave: (event) => {
      source.props.onMouseLeave?.(event)
      if (!overflow) leave()
    },
    onPointerDown: (event) => {
      source.props.onPointerDown?.(event)
      if (!overflow) pointerDownAt.current = Date.now()
      cancelShow()
      cancelHide()
      setPosition(null)
    },
    onFocus: (event) => {
      source.props.onFocus?.(event)
      if (overflow && !event.target.hasAttribute('data-overflow-hint')) return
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
      cancelShow()
      if (overflow || !triggers.current.hover) setPosition(null)
      if (triggers.current.hover) scheduleHover()
    },
  })
  const tooltip = position !== null && label && typeof document !== 'undefined' && document.body !== null
    ? createPortal(<span ref={bubble} id={id} className={css.bubble} role="tooltip"
      onMouseEnter={cancelHide} onMouseLeave={hide}>{label}</span>, document.body)
    : null
  return <>{child}{tooltip}</>
}
