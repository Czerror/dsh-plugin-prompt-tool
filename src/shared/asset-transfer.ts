export const MAX_ASSET_BYTES = 64 * 1024 * 1024
export const MAX_ASSET_FILES = 2048

export interface AssetFile {
  path: string
  content: string
  encoding?: 'utf8' | 'base64'
}

export type ImportKind = 'native-preset' | 'native-character' | 'st-preset' | 'st-character' | 'world-book'
export interface ImportChoices {
  targetId?: string
  targetName?: string
  overwrite?: boolean
  sourceKind?: ImportKind
  promptOrderCharacterId?: string
}

export interface AssetSummary {
  sourceName: string
  kind: ImportKind
  targetId: string
  targetName: string
  exists: boolean
  files: Array<{ path: string; bytes: number }>
  configCount: number
  warnings: string[]
}

export interface AssetImportRequest extends ImportChoices {
  files?: AssetFile[]
  sourceId?: string
  preview?: boolean
  expectedSourceDigest?: string
  expectedPreviewRevision?: string
}

export interface BridgeAssetImportRequest extends AssetImportRequest {
  refreshOnly?: boolean
}

export const ASSET_IMPORT_FIELDS = {
  files: true,
  sourceId: true,
  preview: true,
  expectedSourceDigest: true,
  expectedPreviewRevision: true,
  targetId: true,
  targetName: true,
  overwrite: true,
  sourceKind: true,
  promptOrderCharacterId: true,
} satisfies Record<keyof AssetImportRequest, true>

export const ASSET_IMPORT_FIELD_KEYS = Object.keys(ASSET_IMPORT_FIELDS) as ReadonlyArray<keyof AssetImportRequest>

export interface ModuleExportRequest {
  id: string
  mode?: 'definition' | 'zip'
  preview?: boolean
  writeBack?: 'only' | 'export'
  expectedRevision?: string
  memoryChoices?: Record<string, 'include' | 'exclude'>
}

export interface ModuleExportResult {
  id: string
  name: string
  content: string
  encoding?: 'utf8' | 'base64'
  filename?: string
  revision?: string
  files?: Array<{ path: string; bytes: number }>
  warnings?: string[]
  blockers?: string[]
  memoryConflicts?: Array<{ id: string; name: string }>
  excludedMemoryCount?: number
}
