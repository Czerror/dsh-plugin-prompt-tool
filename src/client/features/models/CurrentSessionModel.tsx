import { useEffect, useId, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller/types'
import type { HostApiPort, NoticePort, SessionModels } from '../../data/store-ports.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { MenuSelect } from '../../ui/MenuSelect.tsx'
import styles from '../../ui/controls.module.css'

interface ModelProps {
  store: HostApiPort & NoticePort
  t: PromptToolTranslate
}

export function CurrentSessionModel({ store, t }: ModelProps): ReactNode {
  const { sessionId, watchModelDirectory } = store
  const titleId = useId()
  const [models, setModels] = useState<SessionModels & { sessionId: string }>()
  useEffect(() => {
    if (sessionId) return watchModelDirectory(sessionId, value => setModels(value && { sessionId, ...value }))
  }, [sessionId, watchModelDirectory])

  return <section className={styles.moduleEmbedded} aria-labelledby={titleId}>
    <header className={styles.moduleEmbeddedHeader}>
      <h4 id={titleId} className={styles.moduleEmbeddedTitle}>{[t('rules.sessionModel'), sessionId].filter(Boolean).join(' · ')}</h4>
    </header>
    <div className={styles.moduleEmbeddedBody}>
      {!sessionId ? t('store.noSession') : models?.sessionId === sessionId
        ? <ModelControls key={sessionId} {...models} store={store} t={t} />
        : t('app.loading')}
    </div>
  </section>
}

function ModelControls({ directory, selectable, store, t }: SessionModels & ModelProps): ReactNode {
  const view = useSyncExternalStore(directory.store.subscribe, directory.store.getSnapshot)
  const { provider, model, reasoningEffort = '' } = view.current ?? {}
  const selected = view.groups.find(group => group.id === provider)?.models.find(item => item.id === model)
  const options = view.groups.flatMap(group => group.models.map(item => ({
    value: JSON.stringify([group.id, item.id]), label: item.name, group: group.id,
    selection: { provider: group.id, model: item.id },
  })))
  const route = view.current ? JSON.stringify([provider, model]) : ''
  if (view.current && !selected) options.push({ value: route, label: view.current.model, group: view.current.provider, selection: view.current })
  const efforts = selected?.reasoning?.efforts.map(level => ({ value: level.id, label: level.name })) ?? []
  if (reasoningEffort && !efforts.some(option => option.value === reasoningEffort)) {
    efforts.push({ value: reasoningEffort, label: t('model.undeclaredEffort', { current: reasoningEffort }) })
  }
  if (efforts.length) efforts.unshift({ value: '', label: t('model.defaultEffort') })

  const disabled = !selectable || view.pending !== null || view.status === 'loading'
  const select = (selection: ModelSelection) => {
    void directory.select(selection).then(result => {
      if (result.ok) store.showNotice('ok', t('rules.sessionModelSaved'))
      else store.showNotice('error', result.error.message)
    }).catch((error: unknown) => store.showNotice('error', String(error)))
  }
  return <div className={styles.sessionModelRow}>
    <MenuSelect compact ariaLabel={t('rules.sessionModel')} placeholder={t('field.default')} value={route} options={options} disabled={disabled}
      onOpen={() => {
        if (view.status === 'error') void directory.load().catch((error: unknown) => store.showNotice('error', String(error)))
      }}
      onChange={value => {
        const option = options.find(item => item.value === value)
        if (option) select(option.selection)
      }} />
    <MenuSelect compact ariaLabel={t('rules.reasoningEffort')} placeholder={t('field.default')} value={reasoningEffort} options={efforts}
      disabled={disabled || !efforts.length || !view.routable}
      onChange={value => { if (provider && model) select({ provider, model, ...(value ? { reasoningEffort: value } : {}) }) }} />
    {view.error && <small role="alert">{view.error}</small>}
  </div>
}
