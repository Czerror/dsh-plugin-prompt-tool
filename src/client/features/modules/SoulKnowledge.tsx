import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { BridgeRequestMap, BridgeValueMap } from '../../../shared/bridge-contract.ts'
import { bridgeCall } from '../../data/bridge-client.ts'
import type { PromptToolHostApi } from '../../data/host-api.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { Button } from '../../ui/Button.tsx'
import { IconChevronDownOutlineRegular } from '../../ui/icons.tsx'
import css from './capabilities.module.css'

interface Props {
  api: PromptToolHostApi
  moduleId: string
  t: PromptToolTranslate
  disabled: boolean
}

export function SoulKnowledge(props: Props): ReactNode {
  const [open, setOpen] = useState(false)
  const { api, t } = props
  const sessionId = api.currentSessionId()
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><IconChevronDownOutlineRegular />{t('knowledge.title')}</summary>
    {open && (sessionId ? <KnowledgeSettings key={`${props.moduleId}:${sessionId}`} {...props} sessionId={sessionId} />
      : <p role="status">{t('knowledge.noSession')}</p>)}
  </details>
}

type Request = BridgeRequestMap['soulKnowledge']

function KnowledgeSettings({ moduleId, sessionId, t, disabled }: Props & { sessionId: string }): ReactNode {
  const [state, setState] = useState<BridgeValueMap['soulKnowledge']>()
  const [error, setError] = useState<string>()
  const [pending, setPending] = useState<Request['action']>()
  const busy = useRef(false)
  const active = useRef(false)
  const noticeId = useId()
  const feedback = useRef<HTMLDivElement>(null)
  const subject = { expectedModuleId: moduleId, sessionId }
  const status: Request = { ...subject, action: 'status' }

  async function run(body: Request): Promise<void> {
    if (busy.current || !active.current || (body.action !== 'status' && disabled)) return
    busy.current = true
    setError(undefined)
    setPending(body.action)
    try {
      const result = await bridgeCall(t, 'soulKnowledge', body, moduleId)
      if (!active.current) return
      if (!result.ok) {
        setState(undefined)
        setError(result.message ?? t('card.operationFailed'))
      } else setState(result.value)
      if (body.action !== 'status' || error) feedback.current?.focus()
    } finally {
      busy.current = false
      if (active.current) setPending(undefined)
    }
  }

  useLayoutEffect(() => {
    active.current = true
    void run(status)
    return () => { active.current = false }
  }, [])

  return <div className={css.knowledge} aria-busy={!!pending}>
    <div className={css.knowledgeState} ref={feedback} tabIndex={-1} role={error ? 'alert' : 'status'}>
      {error ?? (pending ? t(pending === 'status' ? 'app.loading' : 'knowledge.saving')
        : state && t(state.enabled ? 'knowledge.enabled' : 'knowledge.disabled'))}
    </div>
    {state && <>
      <p id={noticeId}>{t('knowledge.shared')}</p>
      <Button variant={state.enabled ? 'outline' : 'primary'} aria-disabled={disabled || !!pending} aria-describedby={noticeId}
        onClick={() => void run({ ...subject, action: state.enabled ? 'disable' : 'enable', expectedRevision: state.revision })}>
        {t(state.enabled ? 'knowledge.disable' : 'knowledge.enable')}
      </Button>
    </>}
    {error && <Button variant="outline" disabled={disabled} onClick={() => void run(status)}>{t('moduleSwitcher.name.reload')}</Button>}
  </div>
}
