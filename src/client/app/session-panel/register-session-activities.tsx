import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { createSessionActivitiesClient } from '../../data/session-activities-client.ts'
import { PROMPT_TOOL_NS, type PromptToolTranslate } from '../../locales.ts'
import { WORKBENCH_ENTRY_ID } from '../workbench/register-workbench.tsx'
import type { SessionActivityNavigateTarget } from '../../../shared/session-activities.ts'

export const SESSION_PANEL_ACTIVITY_ORDER = 350

function SessionPanelActivityIcon() {
  return (
    <svg
      width={16}
      height={16}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-dsh-plugin="prompt-tool"
      data-dsh-part="session-panel-icon"
    >
      <path d="M3.5 2.5h6l3 3v8h-9zM9.5 2.5v3h3M6 8.5h4M8 6.5v4" />
    </svg>
  )
}

export interface RegisterSessionActivitiesOptions {
  readonly t: PromptToolTranslate
  readonly selectModule?: (moduleId: string) => void
}

function navigateToWorkbench(
  ctx: ClientContext,
  target: SessionActivityNavigateTarget,
  selectModule?: (moduleId: string) => void,
): void {
  if (typeof target.moduleId === 'string' && target.moduleId.length > 0) {
    try {
      selectModule?.(target.moduleId)
    } catch {
    }
  }
  const getService = (ctx as { get?: (name: string) => unknown }).get?.bind(ctx)
  if (target.placement !== 'main') {
    const sidebarRight = getService?.('sidebarRight') as { openTab?: (id: string) => unknown } | undefined
    if (typeof sidebarRight?.openTab === 'function') {
      try {
        sidebarRight.openTab(WORKBENCH_ENTRY_ID)
        return
      } catch {
      }
    }
  }
  const layout = getService?.('layout') as { selectPanel?: (id: unknown) => unknown } | undefined
  if (typeof layout?.selectPanel === 'function') {
    try {
      layout.selectPanel(WORKBENCH_ENTRY_ID)
    } catch {
    }
  }
}

export function registerSessionActivities(
  ctx: ClientContext,
  options: RegisterSessionActivitiesOptions,
): () => void {
  if (typeof (ctx as { inject?: unknown }).inject !== 'function') return () => {}

  const fiber = ctx.inject(['sessionPanelActivities'], (scope: ClientContext) => {
    const client = createSessionActivitiesClient({
      formatProducerLabel: (label) => options.t('sessionPanel.source', { label }),
      onNavigate: (target) => navigateToWorkbench(ctx, target, options.selectModule),
    })

    const disposers: Array<() => void> = [() => client.dispose()]
    const own = (dispose: unknown): void => {
      if (typeof dispose === 'function') disposers.push(dispose as () => void)
    }

    const activities = (scope as { sessionPanelActivities?: { register?: (activity: unknown) => unknown } }).sessionPanelActivities
    if (typeof activities?.register === 'function') {
      own(activities.register({
        id: PROMPT_TOOL_NS,
        title: () => options.t('sessionPanel.title'),
        order: SESSION_PANEL_ACTIVITY_ORDER,
        showOnIsland: true,
        observe: (sessionId: string) => client.observe(String(sessionId)),
      }))
    }

    const slots = (scope as { slots?: { inject?: (name: string, factory: () => unknown) => unknown; register?: (meta: unknown, comp: unknown) => unknown } }).slots
    if (typeof slots?.inject === 'function' && typeof slots?.register === 'function') {
      own(slots.inject('conversation.session.panel.activity.icon', () => slots.register!(
        { name: 'conversation.session.panel.activity.icon', key: PROMPT_TOOL_NS, locale: PROMPT_TOOL_NS },
        SessionPanelActivityIcon,
      )))
    }

    const onEvent = (scope as { on?: (name: string, listener: () => void) => unknown }).on
    if (typeof onEvent === 'function') {
      own(onEvent.call(scope, 'connection/reset', () => client.reset()))
    }

    const cleanup = (): void => {
      for (const dispose of disposers.splice(0)) {
        try {
          dispose()
        } catch {
        }
      }
    }

    if (typeof (scope as { effect?: unknown }).effect === 'function') {
      scope.effect(() => cleanup, 'prompt-tool: session-panel-activities')
      return
    }
    return cleanup
  })

  return () => {
    try {
      (fiber as { dispose?: () => unknown } | undefined)?.dispose?.()
    } catch {
    }
  }
}
