import {
  EDIT_TARGET_HEADER,
  SETTINGS_BRIDGE_PREFIX,
  type BridgeResult,
} from '../../shared/bridge-contract.ts'
import { failureReason, record } from '../../shared/values.ts'
import type { PromptToolTranslate } from '../locales.ts'

const isBridgeResultPayload = (payload: unknown): payload is BridgeResult<unknown> => {
  return record(payload) && typeof payload.ok === 'boolean' && (!payload.ok || 'value' in payload)
}

async function readBridgeResponse<T, E = unknown>(t: PromptToolTranslate, response: Response): Promise<BridgeResult<T, E>> {
  const { status } = response
  const text = await response.text()
  if (text.trim().length === 0) {
    return { ok: false, code: 'bridge-response-unknown', message: t('bridge.empty', { status }) }
  }
  let payload: unknown
  try {
    payload = JSON.parse(text) as unknown
  } catch {
    const preview = text.trim().replace(/\s+/g, ' ').slice(0, 80)
    return { ok: false, code: 'bridge-response-unknown', message: t('bridge.notJson', { status, preview }) }
  }
  if (isBridgeResultPayload(payload)) return payload as BridgeResult<T, E>
  return { ok: false, code: 'bridge-response-unknown', message: t('bridge.invalid', { status }) }
}

type BridgePayload = { body: unknown; moduleId?: string } | { file: Blob; fileName: string }

export async function sendBridge<T, E = unknown>(t: PromptToolTranslate, path: string, payload: BridgePayload): Promise<BridgeResult<T, E>> {
  try {
    const { body, headers } = 'file' in payload ? {
      body: payload.file,
      headers: {
        'content-type': payload.file.type || 'application/octet-stream',
        'x-file-name': encodeURIComponent(payload.fileName),
      },
    } : {
      body: JSON.stringify(payload.body ?? {}),
      headers: {
        'content-type': 'application/json',
        ...(payload.moduleId === undefined ? {} : { [EDIT_TARGET_HEADER]: payload.moduleId }),
      },
    }
    const response = await fetch(SETTINGS_BRIDGE_PREFIX + path, { method: 'POST', headers, body })
    return await readBridgeResponse<T, E>(t, response)
  } catch (error) {
    return { ok: false, code: 'bridge-response-unknown', message: failureReason(error) }
  }
}
