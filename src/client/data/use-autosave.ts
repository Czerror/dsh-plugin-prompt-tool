import { useEffect, useRef } from 'react'

export function useAutosave(identity: string, save: () => void) {
  const timer = useRef<number>(undefined)
  const composing = useRef(false)
  const focused = useRef(false)
  const pending = useRef(false)
  const latest = useRef({ identity, save })
  latest.current = { identity, save }
  const cancel = (): void => {
    if (timer.current !== undefined) window.clearTimeout(timer.current)
    timer.current = undefined
  }
  const flush = (): void => {
    cancel()
    pending.current = composing.current
    if (!composing.current) latest.current.save()
  }
  const schedule = (): void => {
    cancel()
    timer.current = window.setTimeout(flush, 0)
  }
  useEffect(() => {
    composing.current = false; focused.current = false; pending.current = false
    return () => {
      const leaving = timer.current !== undefined && !focused.current && !composing.current && latest.current.identity === identity
      cancel(); pending.current = false
      if (leaving) latest.current.save()
    }
  }, [identity])
  return {
    commit: (action: () => void): void => {
      cancel(); pending.current = false
      if (!composing.current) action()
    },
    flush,
    onBlur: () => { focused.current = false; schedule() },
    onFocus: () => { focused.current = true; pending.current = false; cancel() },
    onCompositionStart: () => { composing.current = true },
    onCompositionEnd: () => {
      composing.current = false
      if (pending.current) schedule()
    },
  }
}
