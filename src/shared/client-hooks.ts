import { record } from './values.ts'

export const CLIENT_HOOKS_STREAM_PATH = '/client-hooks/stream'

export type ClientHook =
  | { capability: 'command/executed'; value: true }
  | { capability: 'tool.call.annotation'; value: { toolName: string; label: string } }
  | { capability: 'permission.confirmation.content'; value: { preset: string; text: string } }

const identifier = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value)
const text = (value: unknown, max: number) => typeof value === 'string' && value.length <= max && value.trim().length > 0

export function isClientHook(hook: unknown): hook is ClientHook {
  if (!record(hook) || Object.keys(hook).length !== 2) return false
  const { capability, value } = hook
  if (capability === 'command/executed') return value === true
  if (!record(value) || Object.keys(value).length !== 2) return false
  if (capability === 'tool.call.annotation') return identifier(value.toolName) && text(value.label, 48)
  return capability === 'permission.confirmation.content' && identifier(value.preset) && text(value.text, 512)
}
