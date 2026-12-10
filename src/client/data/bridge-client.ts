import {
  BRIDGE_ENDPOINTS,
  BRIDGE_SUBJECT_POLICY,
  type BridgeEndpointKey,
  type BridgeExtrasOf,
  type BridgeRequestMap,
  type BridgeResponse,
  type BridgeValueMap,
} from '../../shared/bridge-contract.ts'
import {
  postBridge,
  uploadBridge,
} from './bridge-transport.ts'
import { configurationChanged } from './bridge-mutations.ts'
export { subscribeConfigurationChanges } from './bridge-mutations.ts'

export type BridgeKey = BridgeEndpointKey

type BridgeSubjectArgs<K extends BridgeKey> =
  (typeof BRIDGE_SUBJECT_POLICY)[K] extends 'required' ? [subject: string]
    : (typeof BRIDGE_SUBJECT_POLICY)[K] extends 'optional' ? [subject?: string]
      : []

type BridgeArgs<K extends BridgeKey> =
  (typeof BRIDGE_SUBJECT_POLICY)[K] extends 'required'
    ? [body: BridgeRequestMap[K], subject: string]
    : undefined extends BridgeRequestMap[K]
      ? [body?: BridgeRequestMap[K], ...BridgeSubjectArgs<K>]
      : [body: BridgeRequestMap[K], ...BridgeSubjectArgs<K>]

export function bridgeCall<K extends BridgeKey>(endpoint: K, ...args: BridgeArgs<K>): Promise<BridgeResponse<K>>
export function bridgeCall<K extends BridgeKey>(endpoint: K, ...args: [unknown?, string?]): Promise<BridgeResponse<K>> {
  const [body, subject] = args
  const blank = typeof subject !== 'string' || subject.trim().length === 0
  if (blank && BRIDGE_SUBJECT_POLICY[endpoint] === 'required') {
    const missingSubject: BridgeResponse<K> = { ok: false, message: `端点 ${endpoint} 缺少模块主语，未发出请求` }
    return Promise.resolve(missingSubject)
  }
  return postBridge<BridgeValueMap[K], BridgeExtrasOf<K>>(BRIDGE_ENDPOINTS[endpoint], body, blank ? undefined : subject).then(result => {
    if (result.ok || 'persisted' in result && result.persisted === true) configurationChanged(endpoint, body)
    return result
  })
}

export function bridgeUpload(file: Blob, fileName: string): Promise<BridgeResponse<'assetUpload'>> {
  return uploadBridge<BridgeValueMap['assetUpload']>(BRIDGE_ENDPOINTS.assetUpload, file, fileName)
}

export { errorMessage } from './bridge-transport.ts'
export type { BridgeResult, BridgeSettingsView } from './bridge-transport.ts'
