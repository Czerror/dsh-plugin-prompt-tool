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

export function bridgeCall<K extends BridgeKey>(t: PromptToolTranslate, endpoint: K, ...args: BridgeArgs<K>): Promise<BridgeResponse<K>>
export function bridgeCall<K extends BridgeKey>(t: PromptToolTranslate, endpoint: K, ...args: [unknown?, string?]): Promise<BridgeResponse<K>> {
  const [body, subject] = args
  const blank = typeof subject !== 'string' || subject.trim().length === 0
  if (blank && BRIDGE_SUBJECT_POLICY[endpoint] === 'required') {
    const missingSubject: BridgeResponse<K> = { ok: false, message: t('bridge.missingSubject', { endpoint }) }
    return Promise.resolve(missingSubject)
  }
  return sendBridge<BridgeValueMap[K], BridgeExtrasOf<K>>(t, BRIDGE_ENDPOINTS[endpoint], { body, subject: blank ? undefined : subject }).then(result => {
    if (result.ok || 'persisted' in result && result.persisted === true) configurationChanged(endpoint, body)
    return result
  })
}

export function bridgeUpload(t: PromptToolTranslate, file: Blob, fileName: string): Promise<BridgeResponse<'assetUpload'>> {
  return sendBridge<BridgeValueMap['assetUpload']>(t, BRIDGE_ENDPOINTS.assetUpload, { file, fileName })
}

export { failureReason as errorMessage } from '../../shared/values.ts'
export type { BridgeResult } from '../../shared/bridge-contract.ts'
