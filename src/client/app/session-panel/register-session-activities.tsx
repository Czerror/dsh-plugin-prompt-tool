import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import { createSessionActivitiesClient } from '../../data/session-activities-client.ts'
import { bridgeCall } from '../../data/bridge-client.ts'
import { PROMPT_TOOL_NS, type PromptToolTranslate } from '../../locales.ts'
import { WORKBENCH_ENTRY_ID } from '../workbench/register-workbench.tsx'
import { PromptToolIcon } from '../PromptToolIcon.tsx'
import type { ClientHook } from '../../../shared/client-hooks.ts'
import type { SessionActivityNavigateTarget } from '../../../shared/session-activities.ts'
import { isModuleId } from '../../../shared/module-ids.ts'

const SESSION_PANEL_ACTIVITY_ORDER = 350

function SessionPanelActivityIcon() {
  return <PromptToolIcon size={16} part="session-panel-icon" />
}

interface RegisterSessionActivitiesOptions {
  readonly t: PromptToolTranslate
  readonly onClientHooks?: (hooks: readonly ClientHook[]) => void
  readonly selectModule?: (moduleId: string) => void
}

function fillMemoryPrompt(ctx: ClientContext, sessionId: string, moduleId: string, t: PromptToolTranslate): void {
  const binding = ctx.sessions.binding(sessionId as SessionBinding['sessionId'])
  const input = ctx.get('conversation')?.input
  if (!binding || !input) return
  const composer = input.for(binding.ctx)
  const prompt = t('sessionPanel.organizeMemory', { moduleId })
  const { draft, claim } = composer.state.getSnapshot()
  if (claim || !composer.canInsertReferences()) {
    composer.notify('error', t('sessionPanel.draftBlocked'))
    return
  }
  if (!draft.endsWith(prompt)) {
    input.requestDraftInitialization(binding, { prompt, whenDraftExists: 'append' })
  }
  composer.focus()
}

function openWorkbench(ctx: ClientContext, placement: SessionActivityNavigateTarget['placement']): boolean {
  if (placement !== 'main') {
    const sidebarRight = ctx.get('sidebarRight')
    if (sidebarRight) {
      try {
        sidebarRight.openTab(WORKBENCH_ENTRY_ID)
        return true
      } catch {
      }
    }
  }
  const layout = ctx.get('layout')
  if (!layout) return false
  try {
    layout.selectPanel(WORKBENCH_ENTRY_ID as MainPanelId)
    return true
  } catch {
    return false
  }
}

export function registerSessionActivities(
  ctx: ClientContext,
  options: RegisterSessionActivitiesOptions,
): () => void {
  const client = createSessionActivitiesClient({
    onClientHooks: options.onClientHooks,
    stopItem: async (sessionId, itemId) => {
      const response = await bridgeCall(options.t, 'sessionActivityStop', { sessionId, itemId })
      return response.ok && response.value.stopped === true
    },
    formatProducerLabel: (label) => options.t('sessionPanel.source', { label }),
    onNavigate: ({ kind, moduleId, placement }, sessionId) => {
      if (kind === 'memory-organize') {
        if (isModuleId(moduleId)) fillMemoryPrompt(ctx, sessionId, moduleId, options.t)
        return
      }
      if (!openWorkbench(ctx, placement)) return
      if (typeof moduleId === 'string' && moduleId.length > 0) options.selectModule?.(moduleId)
    },
  })
  const off = ctx.on('connection/reset', client.reset)
  const resume = () => {
    if (document.visibilityState === 'visible') client.resume()
  }
  globalThis.document?.addEventListener('visibilitychange', resume)
  const fiber = ctx.inject(['sessionPanelActivities'], (scope) => {
    scope.effect(() => scope.sessionPanelActivities.register({
      id: PROMPT_TOOL_NS,
      title: () => options.t('app.title'),
      order: SESSION_PANEL_ACTIVITY_ORDER,
      showOnIsland: true,
      observe: client.observe,
    }))

    const slots = scope.get('slots')
    if (slots) {
      scope.effect(() => slots.inject('conversation.session.panel.activity.icon', () => slots.register(
        { name: 'conversation.session.panel.activity.icon', key: PROMPT_TOOL_NS, locale: PROMPT_TOOL_NS },
        SessionPanelActivityIcon,
      )))
    }

    const selectModule = options.selectModule
    if (selectModule) {
      const name = 'conversation.session.panel.activity.item.actions'
      scope.inject(['slots', 'layout'], (active) => active.slots.inject(name, () => active.slots.register(
        { name, key: PROMPT_TOOL_NS, locale: PROMPT_TOOL_NS },
        ({ sessionId, itemId, dismissOverlay }: PropsRuntime<typeof name>) => {
          const target = client.navigationTarget(sessionId, itemId)
          if (!target || target.placement === 'main') return null
          const { moduleId } = target
          if (typeof moduleId !== 'string' || moduleId.length === 0) return null
          const label = options.t('sessionPanel.openMain', { moduleId })
          const openMain = () => {
            if (client.navigationTarget(sessionId, itemId) !== target || !openWorkbench(active, 'main')) return
            selectModule(moduleId)
            dismissOverlay()
          }
          return (
            <button type="button" title={label} aria-label={label} onClick={openMain} data-dsh-part="activity-open-main">
              <svg width={14} height={14} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
                <path d="M11 3v10M8.5 8h-5M6 5.5 3.5 8 6 10.5" />
              </svg>
            </button>
          )
        },
      )))
    }
  })

  return () => {
    globalThis.document?.removeEventListener('visibilitychange', resume)
    off()
    client.dispose()
    return fiber.dispose()
  }
}
