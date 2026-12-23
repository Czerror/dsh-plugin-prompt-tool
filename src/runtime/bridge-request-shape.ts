import {
  BRIDGE_ENDPOINTS,
  type BridgeEndpointKey,
  type BridgeRequestMap,
} from '../shared/bridge-contract.ts'
import { ASSET_IMPORT_FIELD_KEYS } from '../shared/asset-transfer.ts'
import { SESSION_ACTIVITIES_STREAM_PATH } from '../shared/session-activities.ts'

type RequestFieldRule =
  | { body: 'none' }
  | { fields: readonly string[] }

const BRIDGE_REQUEST_FIELDS = {
  meta: { body: 'none' },
  bootstrap: { fields: ['sessionId'] },
  models: { fields: ['refresh'] },
  modelReasoning: { fields: ['provider', 'model'] },
  templates: { body: 'none' },
  instructions: { fields: ['sessionId'] },
  agentsFile: { fields: ['sessionId', 'contextId', 'fileId', 'expectedRevision', 'content'] },
  instructionsPolicy: { fields: ['policy', 'expectedRevision'] },
  paramOverrides: { fields: ['overrides', 'promptConfigs', 'rebuild', 'expectedModuleId', 'refreshOnly'] },
  rules: { fields: ['expectedModuleId', 'expectedRevisions', 'expectedRulesAbsent', 'createRule', 'edits', 'activateRuleId', 'validateOnly', 'refreshOnly', 'expectedDefinitionRevision', 'compactEdit'] },
  moduleVariables: { fields: ['scope', 'variables', 'enabled', 'variableGroup', 'expectedModuleId', 'expectedRevisions', 'refreshOnly'] },
  soulKnowledge: { fields: ['action', 'expectedModuleId', 'sessionId', 'expectedRevision', 'root', 'projectDirectory'] },
  customTools: { fields: ['customTools', 'expectedModuleId', 'expectedRevision', 'refreshOnly'] },
  importModulePackage: { fields: [...ASSET_IMPORT_FIELD_KEYS, 'refreshOnly'] },
  assetUpload: { body: 'none' },
  assetRelease: { fields: ['sourceId'] },
  exportModule: { fields: ['id', 'mode', 'preview', 'writeBack', 'expectedRevision', 'memoryChoices'] },
  moduleDelete: { fields: ['id', 'refreshOnly'] },
  moduleClone: { fields: ['id', 'autoSuffix', 'refreshOnly'] },
  moduleDuplicate: { fields: ['id', 'refreshOnly'] },
  moduleOpen: { fields: ['id'] },
  moduleName: { fields: ['name', 'expectedRevision', 'expectedModuleId', 'refreshOnly'] },
  moduleEnable: { fields: ['id', 'enabled', 'refreshOnly'] },
  moduleConfigOrder: { fields: ['moduleId', 'entries', 'expectedRevision', 'refreshOnly'] },
  moduleCapability: { fields: ['action', 'capabilityId', 'capabilities', 'expectedRevision', 'expectedModuleId', 'refreshOnly'] },
  toolCatalog: { fields: ['sessionId'] },
  contextActivationDiagnostics: { fields: ['sessionId'] },
  ruleDiagnostics: { fields: [] },
  sessionActivityStop: { fields: ['sessionId', 'itemId'] },
} as const satisfies Record<BridgeEndpointKey, RequestFieldRule>

type FieldRuleOf<K extends BridgeEndpointKey> = (typeof BRIDGE_REQUEST_FIELDS)[K]
type RequestKeysOf<T> = T extends undefined ? never : keyof NonNullable<T>

type NoneCoverage<K extends BridgeEndpointKey> = FieldRuleOf<K> extends { body: 'none' }
  ? [BridgeRequestMap[K]] extends [undefined] ? true : false
  : true

type FieldsCoverage<K extends BridgeEndpointKey> = FieldRuleOf<K> extends { fields: readonly (infer F)[] }
  ? [Exclude<F, RequestKeysOf<BridgeRequestMap[K]>>] extends [never]
    ? [Exclude<RequestKeysOf<BridgeRequestMap[K]>, F>] extends [never] ? true : false
    : false
  : true

type CoverageOf<K extends BridgeEndpointKey> = [NoneCoverage<K>] extends [true] ? FieldsCoverage<K> : false
type CoverageMap = { [K in BridgeEndpointKey]: CoverageOf<K> }
type BadCoverage = Exclude<CoverageMap[BridgeEndpointKey], true>

const _requestShapeCoverage: BadCoverage extends never ? true : false = true
void _requestShapeCoverage

const RULES_BY_PATH = new Map<string, RequestFieldRule>(
  (Object.entries(BRIDGE_REQUEST_FIELDS) as Array<[BridgeEndpointKey, RequestFieldRule]>)
    .map(([key, rule]) => [BRIDGE_ENDPOINTS[key], rule]),
)
RULES_BY_PATH.set(SESSION_ACTIVITIES_STREAM_PATH, { body: 'none' })

export function assertBridgeRequest(endpoint: string, record: Record<string, unknown>): void {
  const rule = RULES_BY_PATH.get(endpoint)
  if (rule === undefined) throw new Error('未登记请求字段：' + endpoint)
  if ('body' in rule) return
  const unknown = Object.keys(record).filter((key) => !rule.fields.includes(key))
  if (unknown.length > 0) throw new TypeError('未知请求字段：' + unknown.join(', '))
  if (endpoint === BRIDGE_ENDPOINTS.customTools && record.expectedRevision !== undefined
    && (record.customTools === undefined || typeof record.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(record.expectedRevision))) {
    throw new TypeError('工具版本仅用于写入自定义工具')
  }
  if (endpoint !== BRIDGE_ENDPOINTS.moduleCapability) return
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
