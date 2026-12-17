import type { ReactNode } from 'react'
import { Button } from './Button.tsx'
import { HintTooltip } from './HintTooltip.tsx'
import { IconPublishOutlineRegular } from './icons.tsx'

interface PublicationView {
  pending: boolean
  error?: string
}

export function PublicationNotice(props: {
  publication?: PublicationView
  onRetry?: () => void
  pendingLabel: string
  retryLabel: string
  disabled?: boolean
  className?: string
}): ReactNode {
  const { publication, onRetry, pendingLabel, retryLabel, disabled, className } = props
  if (publication === undefined || !publication.pending) return null
  return <p role="alert" className={className}>
    {publication.error ?? pendingLabel}
    {onRetry !== undefined && <HintTooltip label={retryLabel}>
      <Button icon disabled={disabled} aria-label={retryLabel} onClick={onRetry}><IconPublishOutlineRegular /></Button>
    </HintTooltip>}
  </p>
}
