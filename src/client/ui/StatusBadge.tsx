import type { ReactNode } from 'react'
import clsx from 'clsx'
import { StatusDot, type StatusDotTone } from './StatusDot.tsx'
import css from './StatusBadge.module.css'

export type StatusBadgeTone = StatusDotTone

export function StatusBadge(props: {
  tone: StatusBadgeTone
  label: ReactNode
  ariaLabel?: string
  className?: string
}): ReactNode {
  return (
    <span className={clsx(css.badge, props.className)} aria-label={props.ariaLabel}>
      <StatusDot tone={props.tone} />
      <span className={css.tag} data-tone={props.tone}>{props.label}</span>
    </span>
  )
}
