import { SETTINGS_BRIDGE_PREFIX } from '../../shared/bridge-contract.ts'
import { CLIENT_HOOKS_STREAM_PATH, isClientHook, type ClientHook } from '../../shared/client-hooks.ts'

export function subscribeClientHooks(listener: (hooks: readonly ClientHook[]) => void): () => void {
  if (typeof EventSource === 'undefined') return () => {}
  const source = new EventSource(SETTINGS_BRIDGE_PREFIX + CLIENT_HOOKS_STREAM_PATH)
  const reset = () => listener([])
  const receive = (message: Event) => {
    if (!('data' in message) || typeof message.data !== 'string') return reset()
    let hooks: unknown
    try { hooks = JSON.parse(message.data) } catch { return reset() }
    listener(Array.isArray(hooks) && hooks.every(isClientHook) ? hooks : [])
  }
  source.addEventListener('snapshot', receive)
  source.addEventListener('error', reset)
  return () => {
    source.removeEventListener('snapshot', receive)
    source.removeEventListener('error', reset)
    source.close()
  }
}
