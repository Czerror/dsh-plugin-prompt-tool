import { useId, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Button } from './Button.tsx'
import { IconCloseFillRegular } from './icons.tsx'
import { useDialogFocus } from './dialog-focus.ts'
import styles from './controls.module.css'

export function DialogSurface(props: {
  title: string
  closeLabel: string
  role?: 'dialog' | 'alertdialog'
  description?: string
  initialFocusRef?: RefObject<HTMLElement | null>
  returnFocusRef?: RefObject<HTMLElement | null>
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

  const panel = (
    <div
      ref={dialogRef}
      data-compact={props.compact || undefined}
      className={`${styles.templateModal}${props.size === 'wide' ? ` ${styles.templateModalWide}` : ''}`}
      role={props.role ?? 'dialog'}
      tabIndex={-1}
      aria-modal="true"
      aria-labelledby={titleId}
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
          aria-label={props.closeLabel}
          onClick={props.onClose}
        >
          <IconCloseFillRegular />
        </Button>
      </div>
      {props.description !== undefined && <p id={descriptionId} className={styles.confirmDescription}>{props.description}</p>}
      <div className={styles.templateModalList}>{props.children}</div>
      {props.footer !== undefined && <div className={styles.dialogFooter}>{props.footer}</div>}
    </div>
  )
  const surface = <div className={styles.modalBackdrop} onClick={props.onClose}>{panel}</div>
  return typeof document === 'undefined' || document.body === null ? surface : createPortal(surface, document.body)
}
