import type { PreStepDiagnostics } from '../engine/compile/diagnostics.ts'
import type { CapabilityDeclaration } from './capabilities/catalog.ts'
import type { ModuleVariablesRequest, ModuleVariablesSnapshot } from './module-variables.ts'
import type { CompactRulesSnapshot, RuleDefinition, RulesRequest, RulesSnapshot } from './rules.ts'
import type { ModuleConfigIdentity, ModuleConfigMove, ModuleConfigOrderPatch, ModuleConfigOrderSnapshot } from './module-config-order.ts'
import type { AssetSummary, BridgeAssetImportRequest, ImportKind, ModuleExportRequest, ModuleExportResult } from './asset-transfer.ts'
import type { PublicationFailure, PublicationFields } from './publication.ts'
import type { EngineEditorGroup, InjectionPoint, ModuleFacts } from './capabilities/module-configuration.ts'
import { isWorkbenchModuleId } from './module-ids.ts'
import type {
  InstructionFileWriteResult,
  InstructionPolicy,
  InstructionPolicyPatch,
  InstructionsSnapshot,
} from './instructions.ts'

export const SETTINGS_BRIDGE_PREFIX = '/api/prompt-tool/settings'

export const MAX_BRIDGE_BODY_BYTES = 32 * 1024 * 1024

type BridgePaths = {
  [K in keyof BridgeRequestMap | keyof BridgeValueMap]: K extends keyof BridgeRequestMap & keyof BridgeValueMap ? string : never
}

export const BRIDGE_ENDPOINTS = {
  meta: '/meta',
  bootstrap: '/bootstrap',
  models: '/models',
  modelReasoning: '/model-reasoning',
  templates: '/templates',
  instructions: '/instructions',
  agentsFile: '/agents-file',
  instructionsPolicy: '/instructions-policy',
  paramOverrides: '/param-overrides',
  rules: '/rules',
  moduleVariables: '/module-variables',
  soulKnowledge: '/soul-knowledge',
  customTools: '/custom-tools',
  importModulePackage: '/import-module-package',
  assetUpload: '/asset-upload',
  assetRelease: '/asset-release',
  exportModule: '/export-module',
  moduleDelete: '/module-delete',
  moduleClone: '/module-clone',
  moduleDuplicate: '/module-duplicate',
  moduleOpen: '/module-open',
  moduleName: '/module-name',
  moduleEnable: '/module-enable',
  moduleConfigOrder: '/module-config-order',
  moduleCapability: '/module-capability',
  toolCatalog: '/tool-catalog',
  contextActivationDiagnostics: '/context-activation-diagnostics',
  ruleDiagnostics: '/rule-diagnostics',
  sessionActivityStop: '/session-activity-stop',
} as const satisfies BridgePaths

export type BridgeEndpointKey = keyof typeof BRIDGE_ENDPOINTS

type BridgeErrorPayload = { ok: false; code?: string; message?: string; conflicts?: string[]; definitionRevision?: string; effectiveGenerations?: RulesSnapshot['effectiveGenerations'] }

export const EDIT_TARGET_HEADER = 'x-module-id'

type BridgeSubjectPolicy = 'required' | 'optional' | 'none'

export const BRIDGE_SUBJECT_POLICY = {
  meta: 'none',
  bootstrap: 'optional',
  models: 'none',
  modelReasoning: 'none',
  templates: 'none',
  instructions: 'optional',
  agentsFile: 'none',
  instructionsPolicy: 'none',
  paramOverrides: 'optional',
  rules: 'required',
  moduleVariables: 'required',
  soulKnowledge: 'required',
  customTools: 'required',
  importModulePackage: 'none',
  assetUpload: 'none',
  assetRelease: 'none',
  exportModule: 'none',
  moduleDelete: 'optional',
  moduleClone: 'none',
  moduleDuplicate: 'none',
  moduleOpen: 'none',
  moduleName: 'required',
  moduleEnable: 'none',
  moduleConfigOrder: 'none',
  moduleCapability: 'required',
  toolCatalog: 'none',
  contextActivationDiagnostics: 'none',
  ruleDiagnostics: 'none',
  sessionActivityStop: 'none',
} satisfies Record<BridgeEndpointKey, BridgeSubjectPolicy>

export const MODULE_SUBJECT_CONFLICT = 'module-subject-conflict'
export const MODULE_IDENTITY_INVALID = 'module-identity-invalid'
export const MODULE_NOT_DECLARED = 'module-not-declared'

type SubjectHeaderState = { state: 'ok'; id: string } | { state: 'absent' } | { state: 'invalid' }

export function readSubjectHeader(value: unknown): SubjectHeaderState {
  if (value === undefined || value === null) return { state: 'absent' }
  if (typeof value !== 'string') return { state: 'invalid' }
  const id = value.trim()
  return isWorkbenchModuleId(id) ? { state: 'ok', id } : { state: 'invalid' }
}

export function readEditTarget(value: unknown): string | undefined {
  const header = readSubjectHeader(value)
  return header.state === 'ok' ? header.id : undefined
}

export interface ModuleSummary {
  id: string
  name: string
  user?: boolean
  renderable?: boolean
  description?: string
  meta?: Record<string, unknown>
  broken?: string
  enabled?: boolean
  facts?: ModuleFacts
  declares?: string[]
  modelRuleOverrides?: Record<string, boolean>
}

export interface BridgeRequestMap {
  meta: undefined
  bootstrap: { sessionId?: string } | undefined
  models: { refresh?: boolean } | undefined
  modelReasoning: { provider: string; model: string }
  templates: undefined
  instructions: { sessionId?: string } | undefined
  agentsFile: {
    sessionId?: string
    contextId: string
    fileId: string
    expectedRevision: string | null
    content: string
  }
  instructionsPolicy: { policy?: InstructionPolicyPatch; expectedRevision?: string | null } | undefined
  paramOverrides: { overrides?: Record<string, unknown>; promptConfigs?: unknown[]; rebuild?: boolean; expectedModuleId?: string; refreshOnly?: boolean }
  rules: RulesRequest
  moduleVariables: ModuleVariablesRequest
  soulKnowledge: {
    expectedModuleId: string
    sessionId: string
    action: 'status' | 'bind' | 'project' | 'enable' | 'disable'
    expectedRevision?: string
    root?: string
    projectDirectory?: string
  }
  customTools: { customTools?: unknown[]; expectedModuleId?: string; expectedRevision?: string; refreshOnly?: boolean } | undefined
  importModulePackage: BridgeAssetImportRequest
  assetUpload: undefined
  assetRelease: { sourceId: string }
  exportModule: ModuleExportRequest
  moduleDelete: { id: string; refreshOnly?: boolean }
  moduleClone: { id: string; autoSuffix?: boolean; refreshOnly?: boolean }
  moduleDuplicate: { id: string; refreshOnly?: boolean }
  moduleOpen: { id: string }
  moduleName: { name?: string; expectedRevision?: string; expectedModuleId?: string; refreshOnly?: boolean }
  moduleEnable: { id: string; enabled: boolean; refreshOnly?: false } | { refreshOnly: true; id?: never; enabled?: never }
  moduleConfigOrder: { moduleId?: string; refreshOnly?: boolean; entries?: never; expectedRevision?: never; move?: never }
    | { moduleId?: string; entries: ModuleConfigIdentity[]; expectedRevision: string; refreshOnly?: false; move?: never }
    | { move: ModuleConfigMove; expectedRevision: string; entries?: never; moduleId?: never; refreshOnly?: never } | undefined
  moduleCapability: (
    | { action: 'create' | 'remove'; capabilityId: string }
    | { action: 'replace'; capabilities: CapabilityDeclaration[]; expectedRevision: string }
    | { action?: undefined; expectedRevision?: string }
  ) & { expectedModuleId?: string; refreshOnly?: boolean }
  toolCatalog: { sessionId: string }
  contextActivationDiagnostics: { sessionId?: string } | undefined
  ruleDiagnostics: undefined
  sessionActivityStop: { sessionId: string; itemId: string }
}

export interface CapabilityStatus {
  use: string
  agentId: string
  state: 'inherited' | 'mounted' | 'waiting' | 'conflict' | 'unavailable' | 'disabled'
  source?: string
  tools?: readonly string[]
  detail?: string
}

export interface ModuleCapabilitySnapshot {
  revision: string
  capabilities: CapabilityDeclaration[]
  modules: string[]
  status: readonly CapabilityStatus[]
}

export interface ModelReasoningView {
  known: boolean
  efforts: Array<{ id: string; name: string; description?: string }>
  defaultEffort?: string
}

type StConversionClass = 'equivalent' | 'degraded' | 'unsupported' | 'excluded'

export interface StConversionEntryReport {
  sourceId: string
  sourceIndex: number
  targetId?: string
  targetIndex?: number
  sourceName?: string
  sourceFileIndex?: number
  layer?: string
  order?: number
  role?: string
  position?: string
  classification: StConversionClass
  codes: string[]
}

export interface StConversionDiagnostic {
  code: string
  severity: 'warning' | 'info'
  message: string
  entryId?: string
  targetId?: string
  field?: string
}

export interface StConversionReport {
  converter: string
  sourceName: string
  orderGroups: Array<{ characterId: string; selected: boolean; entries: number }>
  entries: StConversionEntryReport[]
  diagnostics: StConversionDiagnostic[]
  summary: {
    inputs: number
    converted: number
    disabled: number
    excluded: number
    unsupported: number
    degraded: number
    needsReview: number
  }
  truncated?: boolean
}

export interface ContextActivationDiagnosticRecord {
  id: string
  stage: 'excluded' | 'rejected' | 'candidate' | 'selected' | 'committed'
  reason: string
  [key: string]: unknown
}

export type RuleOutcomeKind = 'hit' | 'miss' | 'unavailable' | 'error' | 'disabled'
export type PersonaIdentityOutcome = 'matched' | 'target-mismatch' | 'condition-miss' | 'condition-unavailable' | 'error'

export interface RuleDiagnosticRecord {
  moduleId?: string
  ruleId: string
  channel: string
  hit: number
  miss: number
  unavailable: number
  error: number
  identityOutcome?: PersonaIdentityOutcome
  definitionRevision?: string
  actionId?: string
  agentId?: string
  reason?: string
}

export interface StOrderGroupCandidate {
  characterId: string
  entries: number
}

type ImportPreviewStage = 'ready' | 'needs-order-selection' | 'needs-kind-selection'

interface LayerParamContract {
  type: 'string' | 'boolean' | 'object' | 'enum'
  values?: readonly string[]
}

interface LayerContract {
  strategies: readonly string[]
  content: 'text' | 'request' | 'stream' | 'tool-result' | 'subagent-result'
  variables: boolean
  messageMetadata: boolean
  params: Readonly<Record<string, LayerParamContract>>
}

type LayerFieldPolicyKey = 'position' | 'dedupe' | 'promotion' | 'audience' | 'modelScope' | 'merge' | 'order' | 'role' | 'placeholder'

type LayerFieldPolicy = Record<LayerFieldPolicyKey, boolean>

export interface EngineMeta {
  layerOrder: readonly InjectionPoint[]
  injectionLayers?: readonly InjectionPoint[]
  editorGroups: readonly EngineEditorGroup[]
  layerContracts: Partial<Record<InjectionPoint, LayerContract>>
  modules?: ModuleSummary[]
  moduleWarnings?: string[]
  publicationFailures?: readonly PublicationFailure[]
  builtinTemplates?: Array<{ id: string; name: string }>
  layers: string[]
  strategies: string[]
  slotKinds: string[]
  positions: string[]
  dedupes: string[]
  promotions: string[]
  audienceModes: string[]
  modelScopes: string[]
  roles: string[]
  mergeModes: string[]
  fills: string[]
  subjects: string[]
  layerFieldPolicies: Record<string, LayerFieldPolicy>
  layerLabels: Record<string, { title: string; detail: string }>
}

export interface PromptConfigSourceView {
  sequence?: number
}

interface BridgeMetaSection {
  meta: EngineMeta
}

export interface BridgeSessionExtras {
  moduleParams?: Record<string, unknown>
  moduleFacts?: ModuleFacts
  hostDefaultModel?: { provider?: string; model?: string; reasoningEffort?: string }
  modelsAvailable: boolean
  providers: string[]
  modelCatalog: Record<string, string[]>
  modelsError?: string
}

export interface BridgeBootstrapExtras {
  meta: BridgeMetaSection
  overrides: { overrides: Record<string, unknown> }
  globalParams: Record<string, unknown>
  variables?: ModuleVariablesSnapshot
  promptConfigs: Pick<BridgeValueMap['instructions'], 'promptConfigs'>
  instructions: InstructionsSnapshot
}

export type BridgeExtrasOf<K extends BridgeEndpointKey> = K extends 'bootstrap' ? BridgeBootstrapExtras & BridgeSessionExtras : unknown

export type BridgeResult<T, E = unknown> = ({ ok: true; value: T } & E) | BridgeErrorPayload
export type BridgeResponse<K extends BridgeEndpointKey> = BridgeResult<BridgeValueMap[K], BridgeExtrasOf<K>>

export interface TemplateEntry<T> {
  file: string
  content: string
  spec: T
}

export interface BridgeValueMap {
  meta: BridgeMetaSection
  bootstrap: { moduleId?: string }
  models: { modelCatalog: Record<string, string[]>; catalogGeneration?: string }
  modelReasoning: { reasoning: ModelReasoningView }
  templates: { templates: TemplateEntry<RuleDefinition>[]; toolTemplates: TemplateEntry<Record<string, unknown>>[] }
  instructions: { promptConfigs: Array<Record<string, unknown> & PromptConfigSourceView>; instructions: InstructionsSnapshot }
  agentsFile: InstructionFileWriteResult
  instructionsPolicy: { policy: InstructionPolicy; revision: string | null; exists: boolean; error?: string }
  paramOverrides: { overrides?: Record<string, unknown>; effective?: Record<string, unknown>; promptConfigs?: unknown[] } & PublicationFields
  rules: RulesSnapshot | CompactRulesSnapshot
  moduleVariables: ModuleVariablesSnapshot
  soulKnowledge: {
    revision: string
    cwd: string
    root?: string
    projects: string[]
    currentProject?: string
    enabled: boolean
    participating: boolean
    writable: boolean
  }
  customTools: { customTools: unknown[]; revision: string } & PublicationFields
  importModulePackage: {
    id?: string
    backupPath?: string
    preview?: boolean
    state?: ImportPreviewStage
    sourceName?: string
    candidates?: StOrderGroupCandidate[]
    sourceDigest?: string
    previewRevision?: string
    report?: StConversionReport
    summary?: AssetSummary
    kinds?: ImportKind[]
  } & PublicationFields
  assetUpload: { sourceId: string; name: string; bytes: number }
  assetRelease: { released: boolean }
  exportModule: ModuleExportResult
  moduleDelete: { id: string; backupPath?: string } & PublicationFields
  moduleClone: { id: string } & PublicationFields
  moduleDuplicate: { id: string } & PublicationFields
  moduleOpen: { path: string }
  moduleName: { name: string; revision: string } & PublicationFields
  moduleEnable: { enabled: string[] } & PublicationFields
  moduleConfigOrder: (ModuleConfigOrderSnapshot | ModuleConfigOrderPatch) & PublicationFields
  moduleCapability: { changed: boolean; addedModules?: string[]; removedModules?: string[]; capabilityIds: string[]; snapshot?: ModuleCapabilitySnapshot } & PublicationFields
  toolCatalog: { complete: boolean; unlockTool?: string; tools: Array<{ name: string; description?: string }> }
  contextActivationDiagnostics: { preStep?: PreStepDiagnostics; records: ContextActivationDiagnosticRecord[]; truncated: boolean; step: number; evaluated: boolean }
  ruleDiagnostics: { records: RuleDiagnosticRecord[]; dropped?: number; configs?: ModuleConfigOrderSnapshot }
  sessionActivityStop: { stopped: boolean }
}
