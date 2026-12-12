import type { ReactNode } from 'react'
import css from './edge-flow.module.css'

export function EdgeFlow({ path }: { path: string }): ReactNode {
  return <g aria-hidden="true" className={css.streak} style={{ offsetPath: `path("${path}")` }}>
    <ellipse cx="-8" rx="10" ry="3" opacity=".5" />
    <circle r="8" opacity=".2" />
    <circle r="4.5" />
    <circle r="2.5" />
  </g>
}
