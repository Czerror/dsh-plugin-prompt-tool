import { useEffect, useId, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { HostApiPort, ModelsPort, NoticePort } from '../../data/store-ports.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { MenuSelect } from '../../ui/MenuSelect.tsx'
import { buildEffortOptions, buildModelOptions, modelChoiceValue, parseModelChoice } from './model-options.ts'
import styles from '../../ui/controls.module.css'

export function CurrentSessionModel(props: { store: HostApiPort & ModelsPort & NoticePort; t: PromptToolTranslate }): ReactNode {
  const { store, t } = props, face = store.api.sessionModel
  const view = useSyncExternalStore(face.subscribe, face.snapshot)
  const titleId = useId()
  const [busy, setBusy] = useState(false)
  const { provider = '', model = '', reasoningEffort = '' } = view.selection ?? store.hostDefaultModel ?? {}
  useEffect(() => store.ensureModelReasoning(provider, model), [provider, model, store.ensureModelReasoning, store.modelCatalog])
  const options = buildModelOptions(store.modelCatalog, provider && model ? [{ provider, model }] : [])
  const efforts = buildEffortOptions(store.modelReasoning[modelChoiceValue(provider, model)], reasoningEffort, t)
  const select = (selection: Parameters<typeof face.select>[0]): void => {
    if (!view.selectable || busy || !selection.provider || !selection.model) return
    setBusy(true)
    void face.select(selection).then(() => { store.showNotice('ok', t('rules.sessionModelSaved')); void store.load() })
      .catch((error: unknown) => store.showNotice('error', String(error))).finally(() => setBusy(false))
  }
  return <section className={styles.moduleEmbedded} aria-labelledby={titleId}>
    <header className={styles.moduleEmbeddedHeader}>
      <h4 id={titleId} className={styles.moduleEmbeddedTitle}>{[t('rules.sessionModel'), view.sessionId].filter(Boolean).join(' · ')}</h4>
    </header>
    <div className={styles.moduleEmbeddedBody}>
      <div className={styles.sessionModelRow}>
        <MenuSelect compact ariaLabel={t('rules.sessionModel')} placeholder={t('field.default')} value={provider && model ? modelChoiceValue(provider, model) : ''} options={options} disabled={!view.selectable || busy}
          onOpen={store.loadModels} onChange={value => { const next = parseModelChoice(value); if (next) select(next) }} />
        <MenuSelect compact ariaLabel={t('rules.reasoningEffort')} placeholder={t('field.default')} value={reasoningEffort} options={efforts} disabled={!view.selectable || busy || !efforts.length}
          onChange={value => select({ provider, model, ...(value ? { reasoningEffort: value } : {}) })} />
      </div>
    </div>
  </section>
}
