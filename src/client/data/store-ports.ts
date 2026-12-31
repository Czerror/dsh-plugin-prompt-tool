import type { EngineMeta, PromptConfigDraft } from '../prompt-tool-types.ts'
import type { HostDefaultModel, SharedParamKey } from './prompt-tool-fields.ts'
import type { createModuleConfigOrderSession } from './use-module-config-order.ts'
import type { ModuleActions } from './module-actions.ts'
import type { ModuleVariableSettingsPatch, ModuleVariablesView, VariableRow } from './module-variables.ts'
import type { ParamSnapshot } from './param-overrides.ts'
import type { PromptToolHostApi } from './host-api.ts'
import type { WorkspaceDrafts } from './workspace-drafts.ts'
import type { InstructionDraftPool } from './instruction-drafts.ts'
import type { createTemplateRuleWriter } from './template-rule-writer.ts'
import type { ModelReasoningView } from '../../shared/bridge-contract.ts'
import type { InstructionPolicyFileOverride, InstructionPolicySnapshot } from '../../shared/instructions.ts'
import type { ModuleVariableScope } from '../../shared/module-variables.ts'

interface StoreSubscription {
  subscribe(listener: () => void): () => void
  flushNotifications(): void
}

export interface ModuleFactsPort extends StoreSubscription {
  meta: EngineMeta
  sectionDeclared(moduleId: string, ...sections: string[]): boolean
}

export interface DraftsPort extends StoreSubscription {
  editorDrafts: WorkspaceDrafts
  mountEditor(resource: object, refresh: () => void): () => void
  getDraftRevision: (moduleId?: string) => number
  publishDrafts: (moduleId?: string) => void
}

export interface ParamsPort {
  moduleParamsOf: (moduleId: string) => ParamSnapshot
  openParams: (moduleId?: string) => () => void
  setModuleParam: (moduleId: string, key: SharedParamKey, value: unknown) => void
  persistParamOverrides: (moduleId: string, key: SharedParamKey) => Promise<void>
  globalParams: ParamSnapshot
  globalParamsLoaded: boolean
  setGlobalParam: (key: SharedParamKey, value: unknown) => void
  persistGlobalParams: (key: SharedParamKey) => Promise<void>
  publicationOf: (scope: 'module' | 'global', moduleId?: string) => { pending: boolean; error?: string }
  retryParamPublication: (scope: 'module' | 'global', moduleId?: string) => Promise<void>
}

export interface VariablesPort {
  moduleVariables: (moduleId: string) => ModuleVariablesView
  openModuleVariables: (moduleId: string, scope: ModuleVariableScope) => () => void
  setModuleVariablesScope: (moduleId: string, scope: ModuleVariableScope) => void
  setModuleVariables: (moduleId: string, rows: VariableRow[]) => void
  setModuleVariableSettings: (moduleId: string, patch: ModuleVariableSettingsPatch) => void
  saveModuleVariables: (moduleId: string, action?: 'clear') => Promise<boolean>
  discardModuleVariables: (moduleId: string, scope: ModuleVariableScope) => Promise<void>
  retryModuleVariablesPublication: (moduleId: string) => Promise<boolean>
}

export interface InstructionFilesPort {
  instructionCards: PromptConfigDraft[]
  getInstructionPool: () => InstructionDraftPool
  patchInstructionText: (fileId: string, text: string) => void
  persistInstructionFiles: (fileIds?: readonly string[]) => Promise<boolean>
  reloadInstructionFile: (fileId: string) => Promise<void>
  instructionPolicy: InstructionPolicySnapshot
  updateInstructionPolicy: (fileId: string, override: InstructionPolicyFileOverride | null) => Promise<boolean>
}

export interface RuleEditingPort {
  moduleOrder: ReturnType<typeof createModuleConfigOrderSession>
  moduleContentRevision: number
  reconcileRules: () => void
  enqueueRuleTask: <T>(task: () => Promise<T>) => Promise<T>
  createTemplateRule: ReturnType<typeof createTemplateRuleWriter>
}

interface ModuleCapabilityResult {
  ok: boolean
  publication?: { pending: boolean; error?: string }
}

export interface ModuleActionsPort {
  pendingCapabilityRemovals: ReadonlyMap<string, { pending: boolean; error?: string }>
  moduleActions: ModuleActions
  reloadModuleVariables: (moduleId: string) => Promise<void>
  createModule: () => Promise<string | undefined>
  createModuleCapability: (moduleId: string, id: string) => Promise<ModuleCapabilityResult>
  removeModuleCapability: (moduleId: string, id: string) => Promise<ModuleCapabilityResult>
  retryModuleCapability: (moduleId: string) => Promise<ModuleCapabilityResult>
}

export interface NoticePort {
  notice: string
  noticeKind: 'ok' | 'error'
  showNotice: (kind: 'ok' | 'error', message: string) => void
  load: (options?: { silent?: boolean }) => Promise<void>
  loading: boolean
}

export interface ModelsPort {
  loadModels: () => Promise<void>
  ensureModelReasoning: (provider: string, model: string) => void
  modelCatalog: Record<string, string[]>
  modelReasoning: Record<string, ModelReasoningView>
  hostDefaultModel?: HostDefaultModel
}

export interface HostApiPort {
  api: PromptToolHostApi
}
