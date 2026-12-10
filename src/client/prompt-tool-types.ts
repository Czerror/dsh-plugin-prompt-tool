import type { EngineMetaLayerContract, ModuleSummary, PromptConfigSourceView, StConversionReport, StOrderGroupCandidate } from '../shared/bridge-contract.ts'
import type { PublicationFailure } from '../shared/publication.ts'
import type { OfficialOrdersView } from '../shared/official-orders.ts'
import type { AssetImportRequest, AssetSummary } from '../shared/asset-transfer.ts'
import type { RuleDefinition } from '../shared/rules.ts'

export interface ImportPreviewState extends AssetImportRequest {
  sourceDigest: string
  previewRevision?: string
  report?: StConversionReport
  groupCharacterId?: string
  summary?: AssetSummary
}

export interface ImportOrderCandidates {
  sourceName?: string
  candidates: StOrderGroupCandidate[]
}

export type CardOrigin =
  | { kind: 'module'; moduleId: string }
  | { kind: 'instruction-file'; fileId: string; contextId: string | null }

export interface PromptConfigDraft extends PromptConfigSourceView {
  id: string
  name?: string
  enabled?: boolean
  layer?: string
  strategy?: string
  position?: string
  dedupe?: string
  promotion?: string
  audience?: string | null
  modelScope?: string
  configKind?: string
  order?: number
  role?: string
  group?: string
  groupScope?: 'module' | 'cross-module'
  exclusive?: boolean
  mergeMode?: string
  sourceKind?: string
  form?: string
  summary?: string
  text?: string
  texts?: string[]
  templateFile?: string
  fill?: string
  variables?: Record<string, string>
  params?: Record<string, unknown>
  identity?: { field: string; value: string }
  origin?: CardOrigin
  agentControl?: { enabled: boolean; controlRules: string[] }
  contentStatus?: 'ready' | 'missing' | 'unreadable' | 'too-large'
  contentMessage?: string
  contentDirty?: boolean
  contentConflict?: boolean
  contentSaving?: boolean
}

export interface PromptConfigTemplateEntry {
  file: string
  content: string
  spec: RuleDefinition
}

export const LAYER_FIELD_POLICY_KEYS = [
  'position', 'dedupe', 'promotion', 'audience', 'modelScope', 'merge',
  'order', 'role', 'placeholder',
] as const
export type LayerFieldPolicyKey = (typeof LAYER_FIELD_POLICY_KEYS)[number]

export type LayerFieldPolicy = Record<LayerFieldPolicyKey, boolean>

export interface EngineMeta extends EngineMetaLayerContract {
  officialOrders?: OfficialOrdersView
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

export interface ValidationErrorEntry {
  index: number
  id: string
  message: string
}
