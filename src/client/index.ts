import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { createElement } from 'react'
import { install as installStyles } from 'virtual:prompt-tool-styles'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { PromptToolSettingsTransport } from './data/use-prompt-tool-store.ts'
import { createSessionModelFace } from './data/session-model-face.ts'
import { readCurrentSessionId } from './data/session-id-source.ts'
import { bridgeCall, subscribeConfigurationChanges } from './data/bridge-client.ts'
import { registerWorkbenchSlots } from './app/workbench/register-workbench.tsx'
import { registerSessionActivities } from './app/session-panel/register-session-activities.tsx'
import { configPageBrowse } from './app/workspace/workspace-browse-state.ts'
import { createNativeWorkspaceState } from './app/workbench/native-workspace-state.ts'
import { NativeWorkspace, NativeWorkspaceData, type NativeWorkspaceOwner } from './app/workbench/NativeWorkspace.tsx'
import { createWorkspaceStoreHolder } from './data/workspace-state.ts'
import { createRuleDiagnosticsSession } from './data/rule-diagnostics-session.ts'
import type { PromptToolHostApi } from './data/host-api.ts'
import { registerPromptToolLocale } from './locales.ts'
import { PROMPT_TOOL_NS } from '../shared/namespace.ts'

export const inject = [
  'locale',
  'slots',
  'configForms',
  'connection',
  'uiWorkspace',
  'uiSession',
  'remote',
  'remote.agentPresets',
  'remote.session',
  'sessions',
]

export function apply(ctx: ClientContext): void {
  ctx.effect(installStyles)
  ctx.effect(() => registerPromptToolLocale(ctx.locale))
  const t = ctx.locale.bind(PROMPT_TOOL_NS)
  const workspaceState = createNativeWorkspaceState()
  const diagnostics = createRuleDiagnosticsSession()
  const holder = createWorkspaceStoreHolder()
  const connection = ctx.get('connection') as ConnectionHandle
  ctx.effect(() => () => { diagnostics.dispose(); holder.dispose(); workspaceState.dispose() })
  ctx.effect(() => subscribeConfigurationChanges(() => diagnostics.invalidate()))
  ctx.effect(() => ctx.on('connection/reset', () => {
    diagnostics.invalidate()
    if (workspaceState.getSnapshot().active) {
      holder.getSnapshot()?.reconcileRules()
      void bridgeCall('models', { refresh: true }).catch(() => undefined)
    }
  }))
  const scope = ctx.configForms.get<Record<string, unknown>>(PROMPT_TOOL_NS)
  const settings: PromptToolSettingsTransport = {
    scope,
    ensure: () => ctx.configForms.describe().ensure(),
    mutate: async (ops, expectedRevision) => {
      if (!await scope.mutate(ops, expectedRevision)) throw new Error(t('settings.saveRejected'))
      diagnostics.invalidate()
    },
  }
  const sessionApi = (sessionId?: string): PromptToolHostApi => {
    const currentSessionId = () => sessionId
    const subscribeCurrent = () => () => {}
    return {
      currentSessionId,
      isConnected: () => connection.generation.getSnapshot() !== undefined,
      subscribeSessionChange: subscribeCurrent,
      pickDirectory: () => ctx.uiWorkspace.pickDirectory(),
      openPath: async (path) => {
        const result = await ctx.remote.desktopFiles.open({ path })
        if (!result.ok) throw new Error(result.error.message)
      },
      sessionModel: createSessionModelFace(
        {
          currentSessionId,
          subscribeCurrent,
          binding: (id) => ctx.sessions.binding(id as Parameters<typeof ctx.sessions.binding>[0]),
          subagentAddress: (id) => ctx.sessions.subagentAddress(id as Parameters<typeof ctx.sessions.subagentAddress>[0]),
        },
        (request) => ctx.remote.session.selectModel(request as Parameters<typeof ctx.remote.session.selectModel>[0]),
      ),
    }
  }
  let mainSessionId = readCurrentSessionId(ctx.uiSession.adapter, ctx.sessions)
  const mainListeners = new Set<() => void>()
  ctx.effect(() => ctx.uiSession.adapter.current.subscribe(() => {
    const next = readCurrentSessionId(ctx.uiSession.adapter, ctx.sessions)
    if (next === undefined || next === mainSessionId) return
    mainSessionId = next
    for (const listener of mainListeners) listener()
  }))
  const owner: NativeWorkspaceOwner = {
    state: workspaceState, holder, diagnostics, api: sessionApi(), sessionApi, settings, t,
    mainSession: () => mainSessionId,
    subscribeMainSession(listener) { mainListeners.add(listener); return () => { mainListeners.delete(listener) } },
  }
  ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'prompt-tool-data',
  }, () => createElement(NativeWorkspaceData, { owner }))))
  ctx.effect(() => registerWorkbenchSlots(ctx, {
    t,
    renderWorkspace: (props) => createElement(NativeWorkspace, {
      ...props,
      owner,
    }),
  }))
  ctx.effect(() => registerSessionActivities(ctx, {
    t,
    selectModule: (moduleId) => {
      const browse = configPageBrowse(workspaceState.view.browse, 'features')
      workspaceState.view.browse.diagnosticReturn = undefined
      browse.moduleNavigation = moduleId
      browse.publish()
    },
  }))
}
