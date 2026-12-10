import {
  EDIT_TARGET_HEADER,
  SETTINGS_BRIDGE_PREFIX,
  type BridgeErrorPayload,
} from '../../shared/bridge-contract.ts'

export type { BridgeSettingsView } from '../../shared/bridge-contract.ts'

export type BridgeResult<T, E = unknown> = ({ ok: true; value: T } & E) | BridgeErrorPayload

export const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error)

const isBridgeResultPayload = (payload: unknown): payload is BridgeResult<unknown> => {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false
  const record = payload as Record<string, unknown>
  if (typeof record.ok !== 'boolean') return false
  return !record.ok || 'value' in record
}

async function readBridgeResponse<T, E = unknown>(response: Response): Promise<BridgeResult<T, E>> {
  const text = await response.text()
  if (text.trim().length === 0) {
    return { ok: false, code: 'bridge-response-unknown', message: `桥接接口返回空响应（HTTP ${response.status}）` }
  }
  let payload: unknown
  try {
    payload = JSON.parse(text) as unknown
  } catch {
    const preview = text.trim().replace(/\s+/g, ' ').slice(0, 80)
    return { ok: false, code: 'bridge-response-unknown', message: `桥接接口返回非 JSON 响应（HTTP ${response.status}：${preview}）` }
  }
  if (isBridgeResultPayload(payload)) return payload as BridgeResult<T, E>
  return { ok: false, code: 'bridge-response-unknown', message: `invalid settings bridge payload (HTTP ${response.status})` }
}

export async function postBridge<T, E = unknown>(path: string, body: unknown, subject?: string): Promise<BridgeResult<T, E>> {
  try {
    const response = await fetch(SETTINGS_BRIDGE_PREFIX + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(subject === undefined ? {} : { [EDIT_TARGET_HEADER]: subject }) },
      body: JSON.stringify(body ?? {}),
    })
    return await readBridgeResponse<T, E>(response)
  } catch (error) {
    return { ok: false, code: 'bridge-response-unknown', message: errorMessage(error) }
  }
}

export async function uploadBridge<T, E = unknown>(path: string, file: Blob, fileName: string): Promise<BridgeResult<T, E>> {
  try {
    const response = await fetch(SETTINGS_BRIDGE_PREFIX + path, {
      method: 'POST',
      headers: {
        'content-type': file.type || 'application/octet-stream',
        'x-file-name': encodeURIComponent(fileName),
      },
      body: file,
    })
    return await readBridgeResponse<T>(response)
  } catch (error) {
    return { ok: false, code: 'bridge-response-unknown', message: errorMessage(error) }
  }
}
