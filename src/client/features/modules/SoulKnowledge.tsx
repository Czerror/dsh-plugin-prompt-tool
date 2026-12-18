import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { BridgeRequestMap, BridgeValueMap } from '../../../shared/bridge-contract.ts'
import { bridgeCall } from '../../data/bridge-client.ts'
import type { PromptToolHostApi } from '../../data/host-api.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { Button } from '../../ui/Button.tsx'
import { IconChevronDownOutlineRegular, IconFolderOpenOutlineRegular } from '../../ui/icons.tsx'
import { TextInput } from '../../ui/TextInput.tsx'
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
    {open && (sessionId ? <KnowledgeSettings key={sessionId} {...props} sessionId={sessionId} />
      : <p role="status">{t('knowledge.noSession')}</p>)}
  </details>
}

type Action = BridgeRequestMap['soulKnowledge']['action']

function KnowledgeSettings({ api, moduleId, sessionId, t, disabled }: Props & { sessionId: string }): ReactNode {
  const [state, setState] = useState<BridgeValueMap['soulKnowledge']>()
  const [path, setPath] = useState('')
  const [error, setError] = useState<string>()
  const [pending, setPending] = useState<Action | 'pick'>()
  const busy = useRef(false)
  const active = useRef(false)
  const inputId = useId()
  const feedback = useRef<HTMLDivElement>(null)
  const root = state?.root
  const incomplete = !state?.writable || !state.enabled || !state.currentProject || !state.participating
  const others = state?.projects.filter(project => project !== state.currentProject) ?? []
  const locked = disabled || !!pending
  const entered = path.trim()

  async function pickDirectory() {
    setPending('pick')
    try {
      return await api.pickDirectory()
    } catch {
      if (active.current) setError(t('knowledge.pickFailed'))
      return null
    }
  }

  async function run(action: Action, directory?: string): Promise<void> {
    if (busy.current || !active.current || (action !== 'status' && (!state || disabled))) return
    busy.current = true
    setError(undefined)
    try {
      const body: BridgeRequestMap['soulKnowledge'] = { expectedModuleId: moduleId, sessionId, action }
      if (action !== 'status' && state) body.expectedRevision = state.revision
      if (action === 'bind' || action === 'project') {
        const selected = directory || await pickDirectory()
        if (!active.current || !selected) return
        if (action === 'bind') body.root = selected
        else body.projectDirectory = selected
      }
      setPending(action)
      const result = await bridgeCall(t, 'soulKnowledge', body, moduleId)
      if (!active.current) return
      if (!result.ok) {
        setError(result.message ?? t('card.operationFailed'))
        return
      }
      setState(result.value)
      if (action !== 'status' || root !== result.value.root) setPath('')
      if (action !== 'status' || error) feedback.current?.focus()
    } finally {
      busy.current = false
      if (active.current) setPending(undefined)
    }
  }

  useLayoutEffect(() => {
    active.current = true
    void run('status')
    return () => { active.current = false }
  }, [])

  return <div className={css.knowledge} aria-busy={!!pending}>
    <div className={css.knowledgeState} ref={feedback} tabIndex={-1} role="status">
      {pending && pending !== 'pick' ? t(pending === 'status' ? 'app.loading' : 'knowledge.saving')
        : state && (root ? <>
          <span>{t(state.enabled ? 'knowledge.enabled' : 'knowledge.disabled')}</span>
          <span>{t(state.participating ? 'knowledge.participating' : 'knowledge.excluded')}</span>
        </> : t('knowledge.immediate'))}
    </div>
    {state && <>
      <dl>
        {root && <><dt>{t('knowledge.root')}</dt><dd>{root}</dd></>}
        <dt>{t('knowledge.cwd')}</dt><dd>{state.cwd}</dd>
        {root && <><dt>{t('knowledge.project')}</dt><dd>{state.currentProject ?? t('knowledge.noProject')}</dd></>}
      </dl>
      {incomplete && <div>
        {(!root || !state.writable) && <p>{t('knowledge.scope')}</p>}
        <p>{t('knowledge.enableHint')}</p>
      </div>}
      {root && <div className={css.knowledgeActions}>
        {incomplete && <Button variant="primary" aria-disabled={locked} onClick={() => void run('bind', root)}>
          {t(state.enabled ? 'knowledge.complete' : 'knowledge.enable')}
        </Button>}
        {state.enabled && state.currentProject && <Button variant="outline" aria-disabled={locked} onClick={() => void run('disable')}>{t('knowledge.disable')}</Button>}
      </div>}
      <form onSubmit={event => {
        event.preventDefault()
        void run(root ? 'project' : 'bind', entered)
      }}>
        <label htmlFor={inputId}>{t(root ? 'knowledge.projectLabel' : 'knowledge.root')}</label>
        <div className={css.knowledgeActions}>
          <TextInput id={inputId} variant="directory" spellCheck={false} autoComplete="off" readOnly={locked}
            value={path} placeholder={t('knowledge.absolute')} onChange={event => setPath(event.currentTarget.value)} />
          <Button type="submit" variant={root ? 'outline' : 'primary'} aria-disabled={locked}>
            {!entered && <IconFolderOpenOutlineRegular />}
            {entered ? t(root ? 'knowledge.useProject' : 'knowledge.bind') : t(root ? 'knowledge.chooseProject' : 'knowledge.chooseBind')}
          </Button>
        </div>
      </form>
      {others.length > 0 && <label>{t('knowledge.switch')}
        <select value="" disabled={locked} onChange={event => void run('project', event.currentTarget.value)}>
          <option value="" disabled>{t('choice.empty')}</option>
          {others.map(project => <option key={project} value={project}>{project}</option>)}
        </select>
      </label>}
    </>}
    {error && <div className={css.knowledgeActions}>
      <p role="alert">{error}</p>
      <Button variant="outline" disabled={locked} onClick={() => void run('status')}>{t('moduleSwitcher.name.reload')}</Button>
    </div>}
    {root && <p>{t('knowledge.immediate')}</p>}
  </div>
}
