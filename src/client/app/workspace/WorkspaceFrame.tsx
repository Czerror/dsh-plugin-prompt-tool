import type { ReactNode } from 'react'
import type { ModuleFactsPort, NoticePort } from '../../data/store-ports.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { Button } from '../../ui/Button.tsx'
import { HintTooltip } from '../../ui/HintTooltip.tsx'
import { IconRefreshOutlineRegular } from '../../ui/icons.tsx'
import { StatusBar } from '../../ui/StatusBar.tsx'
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
      onChange={store.flushNotifications}
      onClickCapture={dismissSuccess} onKeyDownCapture={event => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) dismissSuccess()
      }}>
      <div className={css.surfaceContent} tabIndex={-1} data-workspace-page="features">
        {loadFailed ? <div className={css.surfaceFeedback}><p role="status">{store.notice}</p><HintTooltip label={t('workspace.retry')}><Button icon aria-label={t('workspace.retry')} onClick={() => void store.load()}><IconRefreshOutlineRegular /></Button></HintTooltip></div>
          : loadingInitial ? <div className={css.surfaceFeedback} role="status" aria-busy="true">{t('app.loading')}</div> : props.children}
      </div>
    </main>
    {!loadFailed && store.notice !== '' && <StatusBar kind={store.noticeKind}>{store.notice}</StatusBar>}
  </div>
}
