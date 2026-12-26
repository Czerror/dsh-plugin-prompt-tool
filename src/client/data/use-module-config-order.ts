import { useSyncExternalStore } from 'react'
import { configIdentityKey, type ModuleConfigOrderSnapshot } from '../../shared/module-config-order.ts'
import type { PromptConfigDraft } from '../prompt-tool-types.ts'
import type { PromptToolTranslate } from '../locales.ts'
import type { RuleEditingPort } from './store-ports.ts'
import { errorMessage } from './bridge-client.ts'
import { moduleOrderConfigs } from './prompt-config-order.ts'
import { readPublication } from '../../shared/publication.ts'
import type { BridgeRequestMap, BridgeResponse } from '../../shared/bridge-contract.ts'

interface ModuleConfigOrderState {
  snapshot?: ModuleConfigOrderSnapshot
  configs: PromptConfigDraft[]
  busy: boolean
  error?: { kind: 'read' | 'save'; message: string }
  publication?: { pending: boolean; error?: string }
}

interface ModuleConfigOrderDeps {
  t: PromptToolTranslate
  request: (body?: BridgeRequestMap['moduleConfigOrder']) => Promise<BridgeResponse<'moduleConfigOrder'>>
}

const emptyState = (): ModuleConfigOrderState => ({ configs: [], busy: false })

export function createModuleConfigOrderSession({ t, request }: ModuleConfigOrderDeps) {
  let state = emptyState()
  let enabled: string | undefined
  let revision: string | undefined
  let generation = 0
  let readPending = false
  const listeners = new Set<() => void>()
  function publish(next: ModuleConfigOrderState): void {
    state = next
    for (const listener of listeners) listener()
  }
  function commit(next: Partial<ModuleConfigOrderState>): void {
    publish({ ...state, ...next })
  }
  async function drain(token: number, preserveError: boolean): Promise<boolean> {
    while (token === generation && readPending) {
      readPending = false
      try {
        const result = await request()
        if (token !== generation || readPending) continue
        if (!result.ok) throw new Error(result.message ?? t('moduleOrder.unavailable'))
        commit({
          snapshot: result.value, configs: moduleOrderConfigs(result.value.entries), busy: false,
          error: preserveError ? state.error : undefined,
        })
        return true
      } catch (cause) {
        if (token !== generation || readPending) continue
        commit({ snapshot: undefined, configs: [], busy: false, error: { kind: 'read', message: errorMessage(cause) } })
        return false
      }
    }
    if (token === generation) commit({ busy: false })
    return false
  }

  const load = async (moduleKey?: string, settings?: string | null, content?: number): Promise<boolean> => {
    if (moduleKey !== undefined) {
      if (moduleKey !== enabled) {
        generation++
        enabled = moduleKey
        revision = undefined
        readPending = false
        if (settings === null) publish(emptyState())
        else state = emptyState()
      }
      if (settings === null) return false
      const version = JSON.stringify([settings, content])
      if (revision === version) return !!state.snapshot
      revision = version
    }
    readPending = true
    if (state.busy) return false
    commit({ busy: true })
    return drain(generation, false)
  }

  async function write(next?: PromptConfigDraft[], reloadConfigs?: () => Promise<boolean>): Promise<boolean> {
    const snapshot = state.snapshot
    if (state.busy || (next ? !snapshot || next === state.configs : !state.publication?.pending)) return false
    const token = generation
    commit({ busy: true })
    try {
      let body: BridgeRequestMap['moduleConfigOrder'] = { refreshOnly: true }
      if (next && snapshot) {
        const byId = new Map(snapshot.entries.map(entry => [configIdentityKey(entry), entry]))
        body = {
          expectedRevision: snapshot.revision,
          entries: next.map(config => {
            const entry = byId.get(config.id)
            if (!entry) throw new Error(t('moduleOrder.unavailable'))
            return { moduleId: entry.moduleId, configId: entry.configId }
          }),
        }
      }
      const result = await request(body)
      if (token !== generation) return false
      if (!result.ok) throw new Error(result.message ?? t('moduleOrder.unavailable'))
      const publication = readPublication(result.value)
      commit({ snapshot: result.value, configs: moduleOrderConfigs(result.value.entries), publication, error: undefined })
      const refreshed = await reloadConfigs?.()
      if (token !== generation) return false
      if (refreshed === false) commit({ error: { kind: 'save', message: t('moduleOrder.refreshFailed') } })
      return !!next || !publication.pending
    } catch (cause) {
      if (token !== generation) return false
      readPending ||= !!next
      commit({ error: { kind: 'save', message: t('moduleOrder.saveFailed', { reason: errorMessage(cause) }) } })
      return false
    } finally {
      await drain(token, true)
    }
  }
  return {
    get state() { return state },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (!listeners.size) revision = undefined
      }
    },
    load,
    save: (next: PromptConfigDraft[], reloadConfigs?: () => Promise<boolean>) => write(next, reloadConfigs),
    retryPublication: () => write(),
    dispose() { generation++; listeners.clear() },
  }
}

export function useModuleConfigOrder({ moduleOrder: session }: RuleEditingPort, reloadConfigs: () => Promise<boolean>) {
  const state = useSyncExternalStore(session.subscribe, () => session.state, () => session.state)
  return { ...state, load: session.load, save: (next: PromptConfigDraft[]) => session.save(next, reloadConfigs), retryPublication: session.retryPublication }
}
