import { bridgeCall, errorMessage, type BridgeResult } from './bridge-client.ts'
import { pendingPublication, refreshOnly, type Publication } from './resource-track.ts'
import { CUSTOM_MODULE_TEMPLATE_ID } from '../../shared/module-ids.ts'
import { readPublication, type PublicationFields } from '../../shared/publication.ts'
import type { BridgeRequestMap, BridgeValueMap } from '../../shared/bridge-contract.ts'
import type { CapabilityDeclaration } from '../../shared/capabilities/catalog.ts'
import type { PromptToolTranslate } from '../locales.ts'

export type ModuleActionResult<T> = BridgeResult<T> & {
  refreshError?: string
  publication?: Publication
}

interface ModuleEnableState {
  busy: boolean
  publication?: ModuleActionResult<unknown>['publication']
  error?: string
  refreshFailed: boolean
}

export function createModuleActions(deps: {
  t: PromptToolTranslate
  enqueue: <T>(task: () => Promise<T>) => Promise<T>
  changed: () => void
  removed: (moduleId: string) => void
  refresh: (moduleId?: string) => Promise<boolean>
}) {
  const { t } = deps
  let refreshSequence = 0
  const refresh = async (moduleId?: string): Promise<boolean> => {
    const sequence = ++refreshSequence
    let refreshed = false
    try { refreshed = await deps.refresh(moduleId) } catch {}
    // 只有模块操作会更新开关状态，页面恢复时的后台读取不参与回执排序。
    if (sequence === refreshSequence) publishEnable({ ...enableState, refreshFailed: !refreshed })
    return refreshed
  }
  const performWrite = async <T extends PublicationFields>(request: () => Promise<BridgeResult<T>>, refreshAfter: false | (() => Promise<boolean>) = () => refresh()): Promise<ModuleActionResult<T>> => {
    let result: BridgeResult<T>
    try { result = await request() } catch (error) { return { ok: false, message: errorMessage(error) } }
    if (!result.ok) return result
    const publication = readPublication(result.value)
    const refreshed = refreshAfter === false || await refreshAfter()
    return { ...result, ...(refreshed ? {} : { refreshError: 'module-refresh-failed' }), publication }
  }
  const write = <T extends PublicationFields>(request: () => Promise<BridgeResult<T>>, refreshAfter?: () => Promise<boolean>): Promise<ModuleActionResult<T>> =>
    deps.enqueue(() => performWrite(request, refreshAfter))

  let enableState: ModuleEnableState = { busy: false, refreshFailed: false }
  let enableJobs = 0
  const publishEnable = (next: ModuleEnableState): void => {
    if (next.busy === enableState.busy && next.error === enableState.error && next.refreshFailed === enableState.refreshFailed
      && next.publication?.error === enableState.publication?.error && next.publication?.pending === enableState.publication?.pending) return
    enableState = next
    deps.changed()
  }
  const beginEnable = (): void => {
    enableJobs++
    publishEnable({ ...enableState, busy: true, error: undefined })
  }
  const finishEnable = (change: Partial<ModuleEnableState>): void => {
    enableJobs--
    publishEnable({ ...enableState, ...change, busy: enableJobs > 0 })
  }
  const writeEnable = async (body: BridgeRequestMap['moduleEnable']): Promise<ModuleActionResult<BridgeValueMap['moduleEnable']>> => {
    beginEnable()
    const retry = body.refreshOnly === true
    let change: Partial<ModuleEnableState> = {}
    try {
      const result = await deps.enqueue(() => performWrite(() => bridgeCall(t, 'moduleEnable', body), !retry || enableState.refreshFailed ? undefined : false))
      if (result.ok) {
        change = { publication: pendingPublication(result.publication) }
      } else {
        const error = result.message ?? result.code ?? t('store.enableFailed')
        change = retry ? { publication: { pending: true, error } } : { error }
      }
      return result
    } catch (error) {
      const message = errorMessage(error)
      change = retry ? { publication: { pending: true, error: message } } : { error: message }
      return { ok: false, message }
    } finally {
      finishEnable(change)
    }
  }
  const retryEnable = async (): Promise<void> => {
    if (enableState.busy) return
    if (enableState.publication?.pending) {
      await writeEnable({ refreshOnly: true })
    } else if (enableState.refreshFailed) {
      beginEnable()
      await deps.enqueue(refresh).catch(() => false)
      finishEnable({})
    }
  }
  let creating: Promise<ModuleActionResult<{ id: string }>> | undefined
  return {
    create: () => creating ??= write(() => bridgeCall(t, 'moduleClone', { id: CUSTOM_MODULE_TEMPLATE_ID, autoSuffix: true })).finally(() => { creating = undefined }),
    clone: (id: string, autoSuffix = false) => write(() => bridgeCall(t, 'moduleClone', { id, autoSuffix })),
    duplicate: (id: string) => write(() => bridgeCall(t, 'moduleDuplicate', { id })),
    remove: (id: string) => write(() => bridgeCall(t, 'moduleDelete', { id }), () => {
      deps.removed(id)
      return refresh()
    }),
    enable: (id: string, enabled: boolean) => writeEnable({ id, enabled }),
    getEnableState: () => enableState,
    retryEnable,
    readName: (id: string) => bridgeCall(t, 'moduleName', { moduleId: id }),
    readResources: (moduleId: string) => bridgeCall(t, 'moduleResources', { moduleId }),
    compose: async (body: BridgeRequestMap['composeModule']) => {
      const result = await write(() => bridgeCall(t, 'composeModule', body),
        () => refresh(body.disableDirect?.length ? undefined : body.moduleId))
      if (result.ok && result.publication?.pending) publishEnable({ ...enableState, publication: result.publication })
      return result
    },
    readCapabilities: (id: string) => bridgeCall(t, 'moduleCapability', { moduleId: id }),
    replaceCapabilities: (id: string, capabilities: CapabilityDeclaration[], expectedRevision: string) => write(
      () => bridgeCall(t, 'moduleCapability', { action: 'replace', capabilities, expectedRevision, moduleId: id })),
    publishCapabilities: (id: string, expectedRevision: string) => write(
      () => bridgeCall(t, 'moduleCapability', refreshOnly(id, { expectedRevision }))),
    rename: (id: string, name: string, expectedRevision: string) => write(
      () => bridgeCall(t, 'moduleName', { name, expectedRevision, moduleId: id }),
      () => refresh(id)),
    open: (id: string) => bridgeCall(t, 'moduleOpen', { id }),
    retryName: (id: string) => write(() => bridgeCall(t, 'moduleName', { moduleId: id, refreshOnly: true }),
      () => refresh(id)),
    retryClone: (id: string) => write(() => bridgeCall(t, 'moduleClone', { id, refreshOnly: true })),
    retryDuplicate: (id: string) => write(() => bridgeCall(t, 'moduleDuplicate', { id, refreshOnly: true })),
    retryDelete: (id: string) => write(() => bridgeCall(t, 'moduleDelete', { id, refreshOnly: true })),
    refresh,
  }
}
export type ModuleActions = ReturnType<typeof createModuleActions>
