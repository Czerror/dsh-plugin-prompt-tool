import { useContext, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { PromptToolTranslate } from '../../locales.ts'
import { AutoSaveSelection } from '../../ui/AutoSaveSelection.ts'
import { Button } from '../../ui/Button.tsx'
import { InspectorText, TextInspector } from './TextInspector.tsx'
import css from './rules.module.css'

export function SoulPersonaField({ t, text, disabled, onChange }: {
  t: PromptToolTranslate
  text: string
  disabled?: boolean
  onChange: (text: string) => void
}): ReactNode {
  const trigger = useRef<HTMLButtonElement>(null)
  const [detail, setDetail] = useState<HTMLElement | null>(null)
  const save = useContext(AutoSaveSelection)
  const close = () => {
    save?.()
    setDetail(null)
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }))
  }
  const label = t('rules.self.label')
  return <div className={css.full}>
    <Button ref={trigger} variant="outline" disabled={disabled}
      onClick={event => setDetail(event.currentTarget.closest<HTMLElement>('[data-rule-detail]'))}>{t('rules.self.edit')}</Button>
    {detail && createPortal(<TextInspector t={t} name={label} detail={t('rules.self.export')} count={text.length}
      onClose={close} onLeave={save}>
      <InspectorText label={label} text={text} readOnly={!!disabled} onChange={onChange} />
    </TextInspector>, detail)}
  </div>
}
