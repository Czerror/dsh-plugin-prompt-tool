import { useId, useRef, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Button } from './Button.tsx'
import { IconCloseFillRegular } from './icons.tsx'
import { useDismissOnOutsidePointer } from './outside-pointer.ts'
import { useAnchoredPopoverStyle } from './anchored-popover.ts'
import { useDialogFocus } from './dialog-focus.ts'
import styles from './controls.module.css'

export function DialogSurface(props: {
  title: string
  ariaLabel?: string
  closeLabel?: string
  role?: 'dialog' | 'alertdialog'
  description?: string
  initialFocusRef?: RefObject<HTMLElement | null>
  returnFocusRef?: RefObject<HTMLElement | null>
  anchorRef?: RefObject<HTMLElement | null>
  size?: 'wide'
  compact?: boolean
  footer?: ReactNode
  onClose: () => void
  onEscape?: () => void
  children: ReactNode
}): ReactNode {
  const { dialogRef, onDialogKeyDown } = useDialogFocus<HTMLDivElement>(true, props.onEscape ?? props.onClose, props)
  const titleId = useId()
  const descriptionId = useId()
  const fallbackAnchorRef = useRef<HTMLElement>(null)
  const anchorRef = props.anchorRef ?? fallbackAnchorRef
  const panelRef = dialogRef as RefObject<HTMLElement | null>
  const anchored = props.anchorRef !== undefined
  const position = useAnchoredPopoverStyle({
    open: anchored,
    anchorRef,
    panelRef,
    gap: 8,
    margin: 12,
  })
  useDismissOnOutsidePointer(anchorRef, anchored, (open) => { if (!open) props.onClose() }, panelRef)

  const panel = (
    <div
      ref={dialogRef}
      data-compact={props.compact || undefined}
      className={`${anchored ? styles.templatePopover : styles.templateModal}${props.size === 'wide' ? ` ${styles.templateModalWide}` : ''}`}
      style={anchored ? position ?? { visibility: 'hidden' } : undefined}
      role={props.role ?? 'dialog'}
      tabIndex={-1}
      aria-modal={anchored ? undefined : true}
      aria-label={props.ariaLabel}
      aria-labelledby={props.ariaLabel === undefined ? titleId : undefined}
      aria-describedby={props.description === undefined ? undefined : descriptionId}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={onDialogKeyDown}
    >
      <div className={styles.templateModalHead}>
        <strong id={titleId}>{props.title}</strong>
        <Button
          variant="ghost"
          size="sm"
          className={styles.dialogClose}
          aria-label={props.closeLabel ?? '关闭'}
          onClick={props.onClose}
        >
          {props.compact ? <IconCloseFillRegular /> : '×'}
        </Button>
      </div>
      {props.description !== undefined && <p id={descriptionId} className={styles.confirmDescription}>{props.description}</p>}
      <div className={styles.templateModalList}>{props.children}</div>
      {props.footer !== undefined && <div className={styles.dialogFooter}>{props.footer}</div>}
    </div>
  )
  const surface = anchored ? panel : <div className={styles.modalBackdrop} onClick={props.onClose}>{panel}</div>
  return typeof document === 'undefined' || document.body === null ? surface : createPortal(surface, document.body)
}
