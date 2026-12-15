import type { PromptConfigSourceView, StConversionReport, StOrderGroupCandidate, TemplateEntry } from '../shared/bridge-contract.ts'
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

type CardOrigin =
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

export type PromptConfigTemplateEntry = TemplateEntry<RuleDefinition>

export type { EngineMeta } from '../shared/bridge-contract.ts'
