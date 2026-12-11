import {
  BRIDGE_ENDPOINTS,
  type BridgeEndpointKey,
  type BridgeRequestMap,
} from './bridge-contract.ts'
import { ASSET_IMPORT_FIELD_KEYS } from './asset-transfer.ts'

type RequestFieldRule =
  | { body: 'none' }
  | { fields: readonly string[] }

export const BRIDGE_REQUEST_FIELDS = {
  meta: { body: 'none' },
  bootstrap: { fields: ['sessionId'] },
  describe: { body: 'none' },
  models: { fields: ['refresh'] },
  modelReasoning: { fields: ['provider', 'model'] },
  mutate: { fields: ['ops', 'expectedRevision'] },
  templates: { body: 'none' },
  promptConfigs: { fields: ['sessionId'] },
  agentsFile: { fields: ['sessionId', 'contextId', 'fileId', 'expectedRevision', 'content'] },
  instructionsPolicy: { fields: ['policy', 'expectedRevision'] },
  paramOverrides: { fields: ['overrides', 'promptConfigs', 'rebuild', 'expectedModuleId', 'refreshOnly'] },
  triggers: { body: 'none' },
  rules: { fields: ['expectedModuleId', 'expectedRevisions', 'expectedRulesAbsent', 'createRule', 'edits', 'activateRuleId', 'validateOnly', 'refreshOnly', 'expectedDefinitionRevision', 'compactEdit'] },
  moduleVariables: { fields: ['scope', 'variables', 'enabled', 'expectedModuleId', 'expectedRevisions', 'refreshOnly'] },
  customTools: { fields: ['customTools', 'expectedModuleId', 'refreshOnly'] },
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
  moduleCapability: { fields: ['action', 'capabilityId', 'recipeId', 'expectedModuleId', 'refreshOnly'] },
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

export function assertBridgeRequest(endpoint: string, record: Record<string, unknown>): void {
  const rule = RULES_BY_PATH.get(endpoint)
  if (rule === undefined) throw new Error('未登记请求字段：' + endpoint)
  if ('body' in rule) return
  const unknown = Object.keys(record).filter((key) => !rule.fields.includes(key))
  if (unknown.length > 0) throw new TypeError('未知请求字段：' + unknown.join(', '))
}
