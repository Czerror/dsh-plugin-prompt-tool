import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { DialogSurface } from './DialogSurface.tsx'
import { Button } from './Button.tsx'
import styles from './controls.module.css'

export function ConfirmDialog(props: {
  title: string
  description: string
  confirmLabel: string
  cancelLabel: string
  failureMessage?: string
  returnFocusRef?: RefObject<HTMLElement | null>
  onConfirm: () => void | Promise<void>
  onCancel: () => void
}): ReactNode {
  const cancelRef = useRef<HTMLButtonElement>(null)
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  useEffect(() => { if (busy) cancelRef.current?.focus() }, [busy])
  const cancel = (): void => { if (!pending.current) props.onCancel() }
  const confirm = async (): Promise<void> => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError(undefined)
    try {
      await props.onConfirm()
      props.onCancel()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : props.failureMessage ?? String(reason))
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  return <DialogSurface title={props.title} description={props.description} role="alertdialog"
    initialFocusRef={cancelRef} returnFocusRef={props.returnFocusRef} closeLabel={props.cancelLabel} onClose={cancel}>
    {error !== undefined && <p className={styles.confirmError} role="alert">{error}</p>}
    <div className={styles.confirmActions} aria-busy={busy}>
      <Button ref={cancelRef} shape="pill" variant="outline" size="md" aria-disabled={busy} onClick={cancel}>{props.cancelLabel}</Button>
      <Button shape="pill" variant="outline" size="md" data-danger disabled={busy} onClick={() => { void confirm() }}>{props.confirmLabel}</Button>
    </div>
  </DialogSurface>
}
