import type { ReactNode } from 'react'
import type { ModuleFactsPort, NoticePort } from '../../data/store-ports.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { Button } from '../../ui/Button.tsx'
import ui from '../../ui/controls.module.css'
import css from './PromptWorkspace.module.css'

export function WorkspaceFrame(props: {
  store: ModuleFactsPort & NoticePort
  t: PromptToolTranslate
  children: ReactNode
}): ReactNode {
  const { store, t } = props
  const dismissSuccess = () => {
    if (store.notice && store.noticeKind === 'ok') store.showNotice('ok', '')
  }
  const loadingInitial = store.loading && store.meta.layers.length === 0
  const loadFailed = !store.loading && store.meta.layers.length === 0 && store.noticeKind === 'error'
  return <div className={`${css.shell} ${ui.workspaceTheme}`} data-d-surface>
    <main className={css.canvas} data-workspace-canvas
      onClickCapture={dismissSuccess} onKeyDownCapture={event => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) dismissSuccess()
      }}>
      <div className={css.surfaceContent} tabIndex={-1} data-workspace-page="features">
        {loadFailed ? <div className={css.surfaceFeedback}><p role="status">{store.notice}</p><Button variant="outline" onClick={() => void store.load()}>{t('workspace.retry')}</Button></div>
          : loadingInitial ? <div className={css.surfaceFeedback} role="status" aria-busy="true">{t('app.loading')}</div> : props.children}
      </div>
    </main>
    {!loadFailed && store.notice !== '' && <p className={css.surfaceNotice} data-kind={store.noticeKind} role="status">{store.notice}</p>}
  </div>
}
