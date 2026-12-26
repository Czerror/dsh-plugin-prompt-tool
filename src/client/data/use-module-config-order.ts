import { useSyncExternalStore } from 'react'
import type { ModuleConfigIdentity, ModuleConfigMove, ModuleConfigOrderPatch, ModuleConfigOrderSnapshot } from '../../shared/module-config-order.ts'
import type { PromptToolTranslate } from '../locales.ts'
import type { RuleEditingPort } from './store-ports.ts'
import { errorMessage } from './bridge-client.ts'
import { applyOrderPatch } from './prompt-config-order.ts'
import { readPublication } from '../../shared/publication.ts'
import type { BridgeRequestMap, BridgeResponse } from '../../shared/bridge-contract.ts'

interface ModuleConfigOrderState {
  snapshot?: ModuleConfigOrderSnapshot
  busy: boolean
  error?: { kind: 'read' | 'save'; message: string }
  publication?: { pending: boolean; error?: string }
}

interface ModuleConfigOrderDeps {
  t: PromptToolTranslate
  request: (body?: BridgeRequestMap['moduleConfigOrder']) => Promise<BridgeResponse<'moduleConfigOrder'>>
}

type ApplyMove = (snapshot: ModuleConfigOrderSnapshot, changes?: ModuleConfigOrderPatch['changes']) => Promise<boolean>
const identity = ({ moduleId, configId }: ModuleConfigIdentity): ModuleConfigIdentity => ({ moduleId, configId })
const emptyState = (): ModuleConfigOrderState => ({ busy: false })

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
        if (!('entries' in result.value)) throw new Error(t('moduleOrder.unavailable'))
        commit({ snapshot: result.value, busy: false, error: preserveError ? state.error : undefined })
        return true
      } catch (cause) {
        if (token !== generation || readPending) continue
        commit({ snapshot: undefined, busy: false, error: { kind: 'read', message: errorMessage(cause) } })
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

  async function write(move?: ModuleConfigMove, apply?: ApplyMove): Promise<boolean> {
    const snapshot = state.snapshot
    if (state.busy || (move ? !snapshot : !state.publication?.pending)) return false
    const token = generation
    commit({ busy: true })
    try {
      const result = await request(move && snapshot ? { expectedRevision: snapshot.revision, move } : { refreshOnly: true })
      if (token !== generation) return false
      if (!result.ok) throw new Error(result.message ?? t('moduleOrder.unavailable'))
      const publication = readPublication(result.value)
      const next = 'entries' in result.value ? result.value : snapshot && applyOrderPatch(snapshot, result.value)
      if (!next) throw new Error(t('moduleOrder.unavailable'))
      commit({ snapshot: next, publication, error: undefined })
      const refreshed = await apply?.(next, 'changes' in result.value ? result.value.changes : undefined)
      if (token !== generation) return false
      if (refreshed === false) commit({ error: { kind: 'save', message: t('moduleOrder.refreshFailed') } })
      return !!move || !publication.pending
    } catch (cause) {
      if (token !== generation) return false
      readPending ||= !!move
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
    move: (source: ModuleConfigIdentity, target: ModuleConfigIdentity, apply?: ApplyMove) => write([identity(source), identity(target)], apply),
    retryPublication: () => write(),
    dispose() { generation++; listeners.clear() },
  }
}

export function useModuleConfigOrder({ moduleOrder: session }: RuleEditingPort, apply: ApplyMove) {
  const state = useSyncExternalStore(session.subscribe, () => session.state, () => session.state)
  const move = (source: ModuleConfigIdentity, target: ModuleConfigIdentity) => session.state.snapshot === state.snapshot
    ? session.move(source, target, apply) : Promise.resolve(false)
  return { ...state, load: session.load, move, retryPublication: session.retryPublication }
}
