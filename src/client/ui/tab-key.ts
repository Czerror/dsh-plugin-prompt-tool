import type { KeyboardEvent as ReactKeyboardEvent } from 'react'

export function nextTabIndex(length: number, current: number, key: string): number | undefined {
  if (length <= 0 || current < 0 || current >= length) return undefined
  if (key === 'ArrowRight') return (current + 1) % length
  if (key === 'ArrowLeft') return (current - 1 + length) % length
  if (key === 'Home') return 0
  if (key === 'End') return length - 1
  return undefined
}

export function tabKeyHandler<T>(
  items: readonly T[],
  current: T,
  onSelect: (item: T) => void,
): (event: ReactKeyboardEvent<HTMLElement>) => void {
  return (event) => {
    const next = nextTabIndex(items.length, items.indexOf(current), event.key)
    if (next === undefined) return
    event.preventDefault()
    onSelect(items[next]!)
    event.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus()
  }
}
