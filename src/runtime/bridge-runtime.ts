import type { Context } from '@deepseek-ai/cordis'
import { basename } from 'node:path'
import type { ModelDetection } from './models.ts'
import type { ClientHooks } from './client-hooks.ts'
import { ModuleConfigOrderError } from '../host/module-config-order.ts'
import { ModuleWriteError } from '../host/module-write.ts'
import type { RuleEditSession } from '../host/module-edit-session.ts'
import { editModuleVariables, readModuleVariables, type ModuleVariablesEdit, type ModuleVariablesResult } from '../host/module-variables.ts'
import { loadModuleDefinition } from '../host/module-slices.ts'
import type { createAssetSources } from '../host/asset-sources.ts'
import type { ModuleVariablesSnapshot } from '../shared/module-variables.ts'
import { published, type PublicationFailure, type PublicationFields, type PublicationState } from '../shared/publication.ts'
import { createTargetQueue } from '../shared/target-queue.ts'
import type { RuleDiagnosticsSnapshot } from './rule-diagnostics.ts'
import type { SoulKnowledgeOwner } from '../host/soul-knowledge.ts'
import { failureReason } from '../shared/values.ts'
import type { CapabilityStatus } from '../shared/bridge-contract.ts'

export interface BridgeDeps {
  clientHooks?: ClientHooks
  knowledge?: () => SoulKnowledgeOwner | undefined
  models: () => ModelDetection
  defaultModel?: () => ReturnType<Context['agentDefaultModel']['currentSelection']> | undefined
  moduleDirectory?: (moduleId?: string) => string
  overridesChanged?: (moduleId?: string) => void | Promise<void>
  rulesChanged?: (moduleId: string, expectedGeneration: string) => void | Promise<void>
  scheduleRuleAdoption?: (moduleId: string, generation: string) => boolean
  moduleGenerations?: (moduleId: string) => Array<{ agentId: string; generation?: string }>
  moduleInstalled?: (id: string) => void | Promise<void>
  capabilityChanged?: (moduleId?: string, expectedRevision?: string) => void | Promise<void>
  capabilityStatus?: (moduleId: string) => readonly CapabilityStatus[]
  moduleListChanged?: () => void | Promise<void>
  schedulePublication?: (moduleId?: string, reason?: 'installed' | 'capability' | 'list') => void
  publicationFailures?: (moduleId?: string) => readonly PublicationFailure[]
  ruleDiagnostics?: () => RuleDiagnosticsSnapshot
  warn?: (message: string) => void
}

type BridgeWrite = (status: number, body: unknown) => void

interface SerialQueue {
  run<T>(task: () => Promise<T>): Promise<T>
}

function createSerialQueue(): SerialQueue {
  const queue = createTargetQueue()
  return { run: task => queue.run('global', task) }
}

export type BridgeRuntime = ReturnType<typeof createBridgeRuntime> & {
  readonly scope: Context
  readonly assetSources: ReturnType<typeof createAssetSources>
  readonly ruleEdits: RuleEditSession
}

export function createBridgeRuntime(deps: BridgeDeps) {
  const pendingVariableSettings = new Map<string, string>()

  const finishModuleChange = async (activate: () => void | Promise<void>): Promise<PublicationState> => {
    try {
      await activate()
      return published()
    } catch (error) {
      return published(`更改已保存，但模块未生效；请重试：${String(error)}`)
    }
  }
  const runOverridesChange = (moduleId?: string): Promise<PublicationState> => finishModuleChange(() => deps.overridesChanged?.(moduleId))
  const refreshModuleList = (): Promise<PublicationState> => finishModuleChange(() => deps.moduleListChanged?.())
  const schedulePublication = async (moduleId?: string, reason?: 'installed' | 'capability' | 'list'): Promise<PublicationFields> => {
    const schedule = deps.schedulePublication
    if (schedule !== undefined) {
      const result = await finishModuleChange(() => schedule(moduleId, reason))
      return result.publicationPending ? result : { persisted: true }
    }
    return reason === 'installed' ? finishModuleChange(() => deps.moduleInstalled?.(moduleId!))
      : reason === 'capability' ? finishModuleChange(() => deps.capabilityChanged?.(moduleId))
        : reason === 'list' ? refreshModuleList() : runOverridesChange(moduleId)
  }
  const writeModuleOrderError = (write: BridgeWrite, error: unknown): void => {
    const known = error instanceof ModuleConfigOrderError || error instanceof ModuleWriteError
    const status = known ? error.status : 500
    const code = known ? error.code : 'module-config-order-failed'
    write(status, { ok: false, code, message: failureReason(error) })
  }

  const variableView = (dir: string): ModuleVariablesSnapshot => ({
    ...readModuleVariables(dir),
    publicationPending: pendingVariableSettings.has(dir),
    ...(pendingVariableSettings.has(dir) ? { publicationError: pendingVariableSettings.get(dir)! } : {}),
  })

  const refreshVariableSettings = async (dir: string): Promise<void> => {
    if (!pendingVariableSettings.has(dir) && deps.schedulePublication === undefined) return
    try { await deps.overridesChanged?.(basename(dir)); pendingVariableSettings.delete(dir) }
    catch (error) { pendingVariableSettings.set(dir, `变量设置已保存，但运行发布失败：${String(error)}`) }
  }
  const saveVariables = async (dir: string, request: ModuleVariablesEdit): Promise<ModuleVariablesResult> => {
    const settingsChanged = request.variableGroup !== undefined || request.enabled !== undefined && request.enabled !== loadModuleDefinition(dir).variablesEnabled
    const committed = editModuleVariables(dir, request)
    if (settingsChanged) pendingVariableSettings.set(dir, '变量设置已保存，等待运行发布')
    if (committed.publicationPending) {
      return { ...committed, ...published(committed.publicationError ?? '变量已保存，等待运行发布') }
    }
    if (settingsChanged && deps.schedulePublication !== undefined) {
      const publication = await schedulePublication(basename(dir))
      if (publication.publicationPending) pendingVariableSettings.set(dir, publication.publicationError ?? '变量设置已保存，等待运行发布')
      else pendingVariableSettings.delete(dir)
      return { ...committed, ...publication }
    }
    if (settingsChanged) await refreshVariableSettings(dir)
    return { ...committed, ...published(pendingVariableSettings.get(dir)) }
  }
  const refreshVariables = async (dir: string): Promise<ModuleVariablesResult> => {
    await refreshVariableSettings(dir)
    return { ...variableView(dir), ...published(pendingVariableSettings.get(dir)) }
  }

  return {
    deps,
    capabilityQueue: createSerialQueue(),
    moduleOrderQueue: createSerialQueue(),
    finishModuleChange,
    runOverridesChange,
    refreshModuleList,
    schedulePublication,
    writeModuleOrderError,
    variableView,
    saveVariables,
    refreshVariables,
  }
}
