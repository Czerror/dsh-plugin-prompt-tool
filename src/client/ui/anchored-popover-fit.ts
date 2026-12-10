export interface AnchoredPopoverFit {
  side: 'top' | 'bottom'
  maxHeight: number
}

const MIN_USABLE_HEIGHT = 160

export function resolveAnchoredPopoverFit(input: {
  anchorTop: number
  anchorBottom: number
  viewportHeight: number
  gap: number
  margin: number
}): AnchoredPopoverFit {
  const below = Math.max(0, input.viewportHeight - input.anchorBottom - input.gap - input.margin)
  const above = Math.max(0, input.anchorTop - input.gap - input.margin)
  const side = below >= MIN_USABLE_HEIGHT || below >= above ? 'bottom' : 'top'
  return { side, maxHeight: side === 'bottom' ? below : above }
}
