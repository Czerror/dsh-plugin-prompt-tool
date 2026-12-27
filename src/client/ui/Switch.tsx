import clsx from 'clsx'
import { useContext } from 'react'
import { AutoSaveSelection } from './AutoSaveSelection.ts'
import css from './primitives.module.css'

export function Switch({ checked, onChange, label, hint, disabled, className }: {
  checked: boolean
  onChange: (checked: boolean) => void
  label: string
  hint?: string
  disabled?: boolean
  className?: string
}) {
  const commitSelection = useContext(AutoSaveSelection)
  return <button type="button" role="switch" aria-checked={checked} aria-label={label} aria-description={hint} data-action-hint={hint}
    disabled={disabled} className={clsx(css.switch, className)} onClick={() => { onChange(!checked); if (commitSelection) queueMicrotask(commitSelection) }}>
    <span className={css.switchTrack} aria-hidden="true"><span className={css.thumb} /></span>
  </button>
}
