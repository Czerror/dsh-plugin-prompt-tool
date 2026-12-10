import type { ReactNode } from 'react'
import css from './StatusDot.module.css'

export type StatusDotTone = 'success' | 'neutral' | 'danger' | 'warning'

export function StatusDot(props: { tone: StatusDotTone }): ReactNode {
  return <i className={css.dot} data-tone={props.tone} aria-hidden="true" />
}
