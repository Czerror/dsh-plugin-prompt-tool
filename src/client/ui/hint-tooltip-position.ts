export type HintTooltipPosition =
  | { kind: 'pointer'; x: number; y: number }
  | { kind: 'focus'; below?: boolean; sideY?: number; left: number; right: number; top: number; bottom: number }

const clamp = (value: number, min: number, max: number): number =>
  max < min ? min : Math.min(Math.max(value, min), max)

export function fitHintTooltipPosition(
  position: HintTooltipPosition,
  bubble: { width: number; height: number },
  viewport: { width: number; height: number },
): { left: number; top: number } {
  const edge = 12
  const gap = 12
  let left: number, top: number
  if (position.kind === 'focus') {
    if (position.sideY !== undefined) {
      const start = position.left - gap - bubble.width
      const end = position.right + gap
      if (start >= edge || end + bubble.width <= viewport.width - edge) {
        return { left: start >= edge ? start : end, top: clamp(position.sideY - bubble.height / 2, edge, viewport.height - edge - bubble.height) }
      }
    }
    left = (position.left + position.right - bubble.width) / 2
    top = position.top - gap - bubble.height
    const below = position.bottom + gap
    if (top < edge || position.below && below + bubble.height <= viewport.height - edge) top = below
  } else {
    left = position.x + gap
    top = position.y + gap
    if (left + bubble.width > viewport.width - edge) left = position.x - bubble.width - gap
    if (top + bubble.height > viewport.height - edge) top = position.y - bubble.height - gap
  }
  return {
    left: clamp(left, edge, viewport.width - edge - bubble.width),
    top: clamp(top, edge, viewport.height - edge - bubble.height),
  }
}
