import { useEffect, useState, useSyncExternalStore } from 'react'
import { configIdentityKey, type ModuleConfigOrderSnapshot } from '../../shared/module-config-order.ts'
import type { PromptConfigDraft } from '../prompt-tool-types.ts'
import type { PromptToolTranslate } from '../locales.ts'
import { bridgeCall, errorMessage } from './bridge-client.ts'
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

interface ModuleConfigOrderRuntime {
  t: PromptToolTranslate
  reloadConfigs?: () => Promise<boolean>
}

interface ModuleConfigOrderDeps extends ModuleConfigOrderRuntime {
  request: (body?: BridgeRequestMap['moduleConfigOrder']) => Promise<BridgeResponse<'moduleConfigOrder'>>
}

interface ModuleConfigOrderSession {
  readonly state: ModuleConfigOrderState
  subscribe(listener: () => void): () => void
  update(runtime: ModuleConfigOrderRuntime): void
  load(): Promise<boolean>
  save(next: PromptConfigDraft[]): Promise<boolean>
  retryPublication(): Promise<boolean>
  reset(): void
  dispose(): void
}

const emptyState = (): ModuleConfigOrderState => ({ configs: [], busy: false })

function createModuleConfigOrderSession(deps: ModuleConfigOrderDeps): ModuleConfigOrderSession {
  let state = emptyState()
  let runtime: ModuleConfigOrderRuntime = { t: deps.t, reloadConfigs: deps.reloadConfigs }
  let generation = 0
  let busy = false
  let listeners: Array<() => void> = []
  const commit = (next: Partial<ModuleConfigOrderState>): void => {
    state = { ...state, ...next }
    for (const listener of listeners) listener()
  }
  const read = async (keepError: boolean): Promise<boolean> => {
    const request = generation
    try {
      const result = await deps.request()
      if (request !== generation) return false
      if (!result.ok) throw new Error(result.message ?? runtime.t('moduleOrder.unavailable'))
      commit({
        snapshot: result.value,
        configs: moduleOrderConfigs(result.value.entries),
        ...(keepError ? {} : { error: undefined }),
      })
      return true
    } catch (cause) {
      if (request !== generation) return false
      commit({ error: { kind: 'read', message: errorMessage(cause) } })
      return false
    }
  }
  const load = async (): Promise<boolean> => {
    if (busy) return false
    busy = true
    const request = generation
    commit({ busy: true })
    const loaded = await read(false)
    if (request === generation) { busy = false; commit({ busy: false }) }
    return loaded
  }
  const save = async (next: PromptConfigDraft[]): Promise<boolean> => {
    const snapshot = state.snapshot
    if (busy || snapshot === undefined || next === state.configs) return false
    busy = true
    const request = generation
    commit({ busy: true, configs: next })
    try {
      const byId = new Map(snapshot.entries.map(entry => [configIdentityKey(entry), entry]))
      const result = await deps.request({
        expectedRevision: snapshot.revision,
        entries: next.map(config => {
          const entry = byId.get(config.id)
          if (entry === undefined) throw new Error(runtime.t('moduleOrder.unavailable'))
          return { moduleId: entry.moduleId, configId: entry.configId }
        }),
      })
      if (request !== generation) return false
      if (!result.ok) throw new Error(result.message ?? runtime.t('moduleOrder.unavailable'))
      const refreshed = await runtime.reloadConfigs?.()
      if (request !== generation) return false
      busy = false
      commit({
        snapshot: result.value,
        configs: moduleOrderConfigs(result.value.entries),
        error: refreshed === false ? { kind: 'save', message: runtime.t('moduleOrder.refreshFailed') } : undefined,
        publication: readPublication(result.value),
        busy: false,
      })
      return true
    } catch (cause) {
      if (request !== generation) return false
      busy = false
      commit({ busy: false, error: { kind: 'save', message: runtime.t('moduleOrder.saveFailed', { reason: errorMessage(cause) }) } })
      await read(true)
      return false
    }
  }
  const retryPublication = async (): Promise<boolean> => {
    if (busy) return false
    busy = true
    const request = generation
    commit({ busy: true })
    try {
      const result = await deps.request({ refreshOnly: true })
      if (request !== generation) return false
      if (!result.ok) throw new Error(result.message ?? runtime.t('moduleOrder.unavailable'))
      const publication = readPublication(result.value)
      commit({
        snapshot: result.value,
        configs: moduleOrderConfigs(result.value.entries),
        publication,
        ...(publication.error === undefined ? { error: undefined } : {}),
      })
      return !publication.pending
    } catch (cause) {
      if (request === generation) commit({ error: { kind: 'save', message: runtime.t('moduleOrder.saveFailed', { reason: errorMessage(cause) }) } })
      return false
    } finally {
      if (request === generation) { busy = false; commit({ busy: false }) }
    }
  }
  const invalidate = (): void => { generation += 1; busy = false }
  return {
    get state() { return state },
    subscribe(listener) {
      listeners = [...listeners, listener]
      return () => { listeners = listeners.filter(entry => entry !== listener) }
    },
    update(next) { runtime = { t: next.t, reloadConfigs: next.reloadConfigs } },
    load,
    save,
    retryPublication,
    reset() { invalidate(); commit({ snapshot: undefined, configs: [], busy: false, error: undefined, publication: undefined }) },
    dispose() { invalidate() },
  }
}

export function useModuleConfigOrder(t: PromptToolTranslate, reloadConfigs?: () => Promise<boolean>) {
  const [session] = useState(() => createModuleConfigOrderSession({
    t,
    reloadConfigs,
    request: (body) => bridgeCall(t, 'moduleConfigOrder', body),
  }))
  useEffect(() => { session.update({ t, reloadConfigs }) })
  useEffect(() => () => { session.dispose() }, [session])
  const state = useSyncExternalStore(session.subscribe, () => session.state, () => session.state)
  return { ...state, load: session.load, save: session.save, retryPublication: session.retryPublication, reset: session.reset }
}
