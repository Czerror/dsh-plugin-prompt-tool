import {
  BRIDGE_ENDPOINTS,
  BRIDGE_SUBJECT_POLICY,
  type BridgeEndpointKey,
  type BridgeExtrasOf,
  type BridgeRequestMap,
  type BridgeResponse,
  type BridgeValueMap,
} from '../../shared/bridge-contract.ts'
import { sendBridge } from './bridge-transport.ts'
import { configurationChanged } from './bridge-mutations.ts'
import type { PromptToolTranslate } from '../locales.ts'
export { subscribeConfigurationChanges } from './bridge-mutations.ts'

type BridgeKey = BridgeEndpointKey

type BridgeArgs<K extends BridgeKey> = undefined extends BridgeRequestMap[K]
  ? [body?: BridgeRequestMap[K]] : [body: BridgeRequestMap[K]]

export function bridgeCall<K extends BridgeKey>(t: PromptToolTranslate, endpoint: K, ...args: BridgeArgs<K>): Promise<BridgeResponse<K>>
export function bridgeCall<K extends BridgeKey>(t: PromptToolTranslate, endpoint: K, input?: BridgeRequestMap[K]): Promise<BridgeResponse<K>> {
  const target = BRIDGE_SUBJECT_POLICY[endpoint]
  let body: unknown = input
  let moduleId: string | undefined
  if (target !== 'none' && input && 'moduleId' in input) {
    const { moduleId: id, ...fields } = input
    moduleId = id
    body = fields
  }
  if ((target === 'required' || moduleId !== undefined) && !moduleId?.trim()) {
    return Promise.resolve({ ok: false, message: t('bridge.missingSubject', { endpoint }) })
  }
  return sendBridge<BridgeValueMap[K], BridgeExtrasOf<K>>(t, BRIDGE_ENDPOINTS[endpoint], { body, moduleId }).then(result => {
    if (result.ok || 'persisted' in result && result.persisted === true) configurationChanged(endpoint, body)
    return result
  })
}

export function bridgeUpload(t: PromptToolTranslate, file: Blob, fileName: string): Promise<BridgeResponse<'assetUpload'>> {
  return sendBridge<BridgeValueMap['assetUpload']>(t, BRIDGE_ENDPOINTS.assetUpload, { file, fileName })
}

export { failureReason as errorMessage } from '../../shared/values.ts'
export type { BridgeResult } from '../../shared/bridge-contract.ts'
