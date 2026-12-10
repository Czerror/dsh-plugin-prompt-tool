const SCROLL_RETRY_MS = 80
const SCROLL_MAX_ATTEMPTS = 25

export const cssEscapeId = (id: string): string => CSS.escape(id)

export function scrollToCreatedCard(selector: string): () => void {
  let attempts = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let frame: number | undefined
  const attempt = (): void => {
    const target = document.querySelector(selector)
    if (target === null) {
      attempts += 1
      if (attempts <= SCROLL_MAX_ATTEMPTS) timer = setTimeout(attempt, SCROLL_RETRY_MS)
      return
    }
    frame = requestAnimationFrame(() => {
      try {
        target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      } catch {
        target.scrollIntoView()
      }
    })
  }
  attempt()
  return () => {
    if (timer !== undefined) clearTimeout(timer)
    if (frame !== undefined) cancelAnimationFrame(frame)
  }
}
