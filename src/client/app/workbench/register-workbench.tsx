import { createElement as h, type ReactNode } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-working-directory/types'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { PromptToolIcon } from '../PromptToolIcon.tsx'
import type { PromptToolTranslate } from '../../locales.ts'
import { PROMPT_TOOL_NS } from '../../locales.ts'

export const WORKBENCH_ENTRY_ID = PROMPT_TOOL_NS
const WORKBENCH_VIEW_ID = 'prompt-tool-workbench'
export interface NativeWorkbenchRenderProps { sessionId?: string; directory?: string | null; visible: boolean }
interface NativeWorkbenchFace { t: PromptToolTranslate; renderWorkspace: (props: NativeWorkbenchRenderProps) => ReactNode }

function useLocalDirectory(useProjection: PropsRuntime<'conversation.view'>['useProjection']) {
  const cwd = useProjection('workingDirectory')
  const host = useProjection('workingDirectoryHost')
  return host ? null : cwd ?? undefined
}

export function registerWorkbenchSlots(ctx: ClientContext, face: NativeWorkbenchFace): () => void {
  const disposers: Array<() => void> = []
  disposers.push(ctx.slots.inject('main', () => ctx.slots.register(
    { name: 'main', key: WORKBENCH_ENTRY_ID, locale: PROMPT_TOOL_NS },
    () => face.renderWorkspace({ visible: true }),
  )))
  disposers.push(ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
    { name: 'sidebar.panellist', id: WORKBENCH_ENTRY_ID, order: 60, locale: PROMPT_TOOL_NS, label: () => face.t('app.title') },
    PromptToolIcon,
  )))
  disposers.push(ctx.slots.inject('conversation.view', () => ctx.slots.register(
    { name: 'conversation.view', id: WORKBENCH_VIEW_ID, order: 20, locale: PROMPT_TOOL_NS, label: () => face.t('app.title') },
    ({ sessionId, useProjection }: PropsRuntime<'conversation.view'>) =>
      face.renderWorkspace({ sessionId, directory: useLocalDirectory(useProjection), visible: true }),
  )))
  const fiber = ctx.inject(['sidebarRightTabs'], (injected) => {
    const tabs = injected.sidebarRightTabs
    const local: Array<() => void> = []
    local.push(tabs.register({ id: WORKBENCH_ENTRY_ID, kind: WORKBENCH_ENTRY_ID, title: () => face.t('app.title'), guide: [{ id: WORKBENCH_ENTRY_ID, order: 60, title: () => face.t('app.title'), description: () => face.t('app.title'), icon: PromptToolIcon }] }))
    local.push(injected.slots.inject('sidebar.right.pane.tab', () => injected.slots.register(
      { name: 'sidebar.right.pane.tab', key: WORKBENCH_ENTRY_ID, locale: PROMPT_TOOL_NS },
      (props: PropsRuntime<'sidebar.right.pane.tab'>) => {
        const info = props.useTabInfo()
        return face.renderWorkspace({ sessionId: props.sessionId, directory: useLocalDirectory(props.useProjection), visible: info.tab.visible })
      },
    )))
    local.push(injected.slots.inject('sidebar.right.pane.tab.title', () => injected.slots.register(
      { name: 'sidebar.right.pane.tab.title', key: WORKBENCH_ENTRY_ID }, () => h('span', null, face.t('app.title')),
    )))
    return () => { for (const dispose of local.splice(0)) dispose() }
  })
  disposers.push(fiber.dispose)
  return () => { for (const dispose of disposers.splice(0)) dispose() }
}
