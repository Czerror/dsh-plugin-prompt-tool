import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { BridgeRequestMap, BridgeValueMap } from '../../../shared/bridge-contract.ts'
import { bridgeCall } from '../../data/bridge-client.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { Button } from '../../ui/Button.tsx'
import css from './capabilities.module.css'

type Request = BridgeRequestMap['memoryKnowledge']

export function MemoryKnowledge({ moduleId, t, disabled }: {
  moduleId: string
  t: PromptToolTranslate
  disabled: boolean
}): ReactNode {
  const [state, setState] = useState<BridgeValueMap['memoryKnowledge']>()
  const [error, setError] = useState<string>()
  const [pending, setPending] = useState(false)
  const active = useRef(false)
  const subject = { expectedModuleId: moduleId }
  const status: Request = { ...subject, action: 'status' }

  async function run(body: Request): Promise<void> {
    setPending(true)
    const result = await bridgeCall(t, 'memoryKnowledge', body, moduleId)
    if (!active.current) return
    setPending(false)
    if (result.ok) {
      setState(result.value)
      setError(undefined)
    } else {
      setState(undefined)
      setError(result.message || t('card.operationFailed'))
    }
  }

  useLayoutEffect(() => {
    active.current = true
    void run(status)
    return () => { active.current = false }
  }, [])

  return <div className={css.knowledge} aria-busy={pending}>
    {error && <p role="alert">{error}</p>}
    {(state || error) && <Button variant="outline" aria-disabled={disabled || pending} onClick={() => {
      if (disabled || pending) return
      if (!state) void run(status)
      else void run({ ...subject, action: state.enabled ? 'disable' : 'enable', expectedRevision: state.revision })
    }}>
      {t(!state ? 'moduleSwitcher.name.reload' : state.enabled ? 'knowledge.pause' : 'knowledge.resume')}
    </Button>}
    {pending && <span role="status">{t('app.loading')}</span>}
  </div>
}
