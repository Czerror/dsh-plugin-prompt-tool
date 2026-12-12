import type { ReactNode } from 'react'
import css from './edge-flow.module.css'

export function EdgeFlow({ path }: { path: string }): ReactNode {
  const motion = { offsetPath: `path("${path}")` }
  return <g aria-hidden="true" className={css.flow}>
    <g className={css.flight}>
      <ellipse style={motion} rx="2" ry="1.5" opacity=".3" />
      <ellipse style={motion} rx="3" ry="2" opacity=".55" />
      <ellipse style={motion} rx="5" ry="2.5" opacity=".8" />
      <g style={motion}>
        <circle r="10" opacity=".12" />
        <circle r="7" opacity=".24" />
        <circle r="4.5" />
        <circle r="2.5" className={css.core} />
      </g>
    </g>
    <circle style={motion} className={css.ripple} r="6" />
  </g>
}
