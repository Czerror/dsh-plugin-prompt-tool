import type { EngineMeta } from '../prompt-tool-types.ts'
import type { Fields, HostDefaultModel, SharedParamKey } from './prompt-tool-fields.ts'
import type { ModuleActions } from './module-actions.ts'
import type { ModuleVariablesView } from './module-variables.ts'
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
}

export interface ModuleFactsPort extends StoreSubscription {
  meta: EngineMeta
  sectionDeclared(moduleId: string, ...sections: string[]): boolean
  fields: Fields
  getFields: () => Fields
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
  persistParamOverrides: (moduleId: string) => Promise<void>
  globalParams: ParamSnapshot
  globalParamsLoaded: boolean
  setGlobalParam: (key: SharedParamKey, value: unknown) => void
  persistGlobalParams: () => Promise<void>
  publicationOf: (scope: 'module' | 'global', moduleId?: string) => { pending: boolean; error?: string }
  retryParamPublication: (scope: 'module' | 'global', moduleId?: string) => Promise<void>
}

export interface VariablesPort {
  moduleVariables: (moduleId: string) => ModuleVariablesView
  openModuleVariables: (moduleId: string, scope: ModuleVariableScope) => (() => void) | undefined
  setModuleVariablesScope: (moduleId: string, scope: ModuleVariableScope) => void
  setModuleVariables: (moduleId: string, value: Record<string, string>) => void
  setModuleVariablesEnabled: (moduleId: string, value: boolean) => void
  saveModuleVariables: (moduleId: string, next?: Record<string, string>, enabled?: boolean) => Promise<boolean>
  retryModuleVariablesPublication: (moduleId: string) => Promise<boolean>
}

export interface InstructionFilesPort {
  getInstructionPool: () => InstructionDraftPool
  patchInstructionText: (fileId: string, text: string) => void
  persistInstructionFiles: (fileIds?: readonly string[]) => Promise<boolean>
  reloadInstructionFile: (fileId: string) => Promise<void>
  instructionPolicy: InstructionPolicySnapshot
  updateInstructionPolicy: (fileId: string, override: InstructionPolicyFileOverride | null) => Promise<boolean>
}

export interface RuleEditingPort {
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
  moduleActions: ModuleActions
  createModule: () => Promise<string | undefined>
  toggle: () => void
  createModuleCapability: (moduleId: string, id: string) => Promise<ModuleCapabilityResult>
  removeModuleCapability: (moduleId: string, id: string) => Promise<ModuleCapabilityResult>
  retryModuleCapability: (moduleId: string) => Promise<ModuleCapabilityResult>
  dirtySwitches: boolean
}

export interface NoticePort {
  notice: string
  noticeKind: 'ok' | 'error'
  showNotice: (kind: 'ok' | 'error', message: string) => void
  load: (options?: { silent?: boolean }) => Promise<Fields>
  loading: boolean
}

export interface ModelsPort {
  ensureModelReasoning: (provider: string, model: string) => void
  modelCatalog: Record<string, string[]>
  modelReasoning: Record<string, ModelReasoningView>
  hostDefaultModel?: HostDefaultModel
}

export interface HostApiPort {
  api: PromptToolHostApi
}
