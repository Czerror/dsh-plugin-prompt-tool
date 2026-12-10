export const POINTER_FOCUS_WINDOW_MS = 500

export function isKeyboardFocus(element: { matches?: (selector: string) => boolean }): boolean {
  if (typeof element.matches !== 'function') return true
  try {
    return element.matches(':focus-visible')
  } catch {
    return true
  }
}

export function shouldLockFocus(options: {
  element: { matches?: (selector: string) => boolean }
  pointerDownAt: number
  now: number
}): boolean {
  if (options.now - options.pointerDownAt < POINTER_FOCUS_WINDOW_MS) return false
  return isKeyboardFocus(options.element)
}
