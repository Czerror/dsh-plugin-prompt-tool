import {
  type BridgeEndpointKey,
  type BridgeRequestMap,
  type BRIDGE_SUBJECT_POLICY,
} from '../shared/bridge-contract.ts'
import { ASSET_IMPORT_FIELD_KEYS } from '../shared/asset-transfer.ts'

type RequestFieldRule =
  | { body: 'none' }
  | { fields: readonly string[] }

const BRIDGE_REQUEST_FIELDS = {
  meta: { body: 'none' },
  bootstrap: { fields: ['sessionId'] },
  templates: { body: 'none' },
  instructions: { fields: ['sessionId'] },
  agentsFile: { fields: ['sessionId', 'contextId', 'fileId', 'expectedRevision', 'content'] },
  instructionsPolicy: { fields: ['policy', 'expectedRevision'] },
  paramOverrides: { fields: ['overrides', 'promptConfigs', 'rebuild', 'refreshOnly'] },
  rules: { fields: ['expectedRevisions', 'expectedRulesAbsent', 'createRule', 'edits', 'activateRuleId', 'validateOnly', 'refreshOnly', 'expectedDefinitionRevision', 'compactEdit', 'baseDefinitionRevision'] },
  moduleVariables: { fields: ['scope', 'variables', 'enabled', 'variableGroup', 'expectedRevisions', 'refreshOnly'] },
  memoryKnowledge: { fields: ['action', 'expectedRevision'] },
  customTools: { fields: ['customTools', 'expectedRevision', 'refreshOnly'] },
  importModulePackage: { fields: [...ASSET_IMPORT_FIELD_KEYS, 'refreshOnly'] },
  assetUpload: { body: 'none' },
  assetRelease: { fields: ['sourceId'] },
  exportModule: { fields: ['id', 'mode', 'preview', 'writeBack', 'expectedRevision'] },
  moduleDelete: { fields: ['id', 'refreshOnly'] },
  moduleClone: { fields: ['id', 'autoSuffix', 'refreshOnly'] },
  createPersonalRule: { fields: ['rule'] },
  moduleResources: { fields: [] },
  composeModule: { fields: ['name', 'expectedRevision', 'resourceRefs', 'disableDirect', 'sourceRevisions'] },
  moduleDuplicate: { fields: ['id', 'refreshOnly'] },
  moduleOpen: { fields: ['id'] },
  moduleName: { fields: ['name', 'expectedRevision', 'refreshOnly'] },
  moduleEnable: { fields: ['id', 'enabled', 'refreshOnly'] },
  moduleConfigOrder: { fields: ['moduleId', 'entries', 'move', 'expectedRevision', 'refreshOnly'] },
  moduleCapability: { fields: ['action', 'capabilityId', 'capabilities', 'expectedRevision', 'refreshOnly'] },
  toolCatalog: { fields: ['sessionId'] },
  systemSections: { fields: ['sessionId', 'name'] },
  contextActivationDiagnostics: { fields: ['sessionId'] },
  ruleDiagnostics: { fields: [] },
  sessionActivityStop: { fields: ['sessionId', 'itemId'] },
} as const satisfies Record<BridgeEndpointKey, RequestFieldRule>

type FieldRuleOf<K extends BridgeEndpointKey> = (typeof BRIDGE_REQUEST_FIELDS)[K]
type RequestKeysOf<K extends BridgeEndpointKey, T = BridgeRequestMap[K]> = T extends undefined ? never
  : (typeof BRIDGE_SUBJECT_POLICY)[K] extends 'none' ? keyof T : Exclude<keyof T, 'moduleId'>

type NoneCoverage<K extends BridgeEndpointKey> = FieldRuleOf<K> extends { body: 'none' }
  ? [BridgeRequestMap[K]] extends [undefined] ? true : false
  : true

type FieldsCoverage<K extends BridgeEndpointKey> = FieldRuleOf<K> extends { fields: readonly (infer F)[] }
  ? [Exclude<F, RequestKeysOf<K>>] extends [never]
    ? [Exclude<RequestKeysOf<K>, F>] extends [never] ? true : false
    : false
  : true

type CoverageOf<K extends BridgeEndpointKey> = [NoneCoverage<K>] extends [true] ? FieldsCoverage<K> : false
type CoverageMap = { [K in BridgeEndpointKey]: CoverageOf<K> }
type BadCoverage = Exclude<CoverageMap[BridgeEndpointKey], true>

const _requestShapeCoverage: BadCoverage extends never ? true : false = true
void _requestShapeCoverage

export function readSessionIdField(body: Record<string, unknown>): { ok: true; sessionId?: string } | { ok: false; message: string } {
  const value = body.sessionId
  if (value === undefined || value === null) return { ok: true }
  if (typeof value !== 'string') return { ok: false, message: 'sessionId must be a string' }
  const trimmed = value.trim()
  if (trimmed.length === 0) return { ok: true }
  if (trimmed.length > 256) return { ok: false, message: 'sessionId 长度不能超过 256' }
  return { ok: true, sessionId: trimmed }
}

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/i
export function requestBodyMode(endpoint: BridgeEndpointKey): 'none' | 'json' {
  return 'body' in BRIDGE_REQUEST_FIELDS[endpoint] ? 'none' : 'json'
}

export function assertBridgeRequest(endpoint: BridgeEndpointKey, record: Record<string, unknown>): void {
  const rule: RequestFieldRule = BRIDGE_REQUEST_FIELDS[endpoint]
  if ('body' in rule) return
  const unknown = Object.keys(record).filter((key) => !rule.fields.includes(key))
  if (unknown.length > 0) throw new TypeError('未知请求字段：' + unknown.join(', '))
  if (endpoint === 'customTools' && record.expectedRevision !== undefined
    && (record.customTools === undefined || typeof record.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(record.expectedRevision))) {
    throw new TypeError('工具版本仅用于写入自定义工具')
  }
  if (endpoint !== 'moduleCapability') return
  const { action, capabilities, capabilityId, expectedRevision, refreshOnly } = record
  if (refreshOnly !== undefined && typeof refreshOnly !== 'boolean') throw new TypeError('refreshOnly 必须是布尔值')
  if (refreshOnly && action !== undefined) throw new TypeError('仅重试发布时不能修改能力')
  if (action !== 'create' && action !== 'remove' && capabilityId !== undefined
    || action !== 'replace' && capabilities !== undefined) throw new TypeError('能力操作与字段不匹配')
  if (action === 'replace' && !Array.isArray(capabilities)) throw new TypeError('capabilities 必须是数组')
  if (action === 'replace' || expectedRevision !== undefined) {
    if (action !== 'replace' && !refreshOnly || typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision)) {
      throw new TypeError('能力操作需要对应的定义版本')
    }
  }
}
