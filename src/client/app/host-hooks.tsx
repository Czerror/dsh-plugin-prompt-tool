import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-commands/client'
import type {} from '@deepseek-ai/dsh-client-ui-permission-presets/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-tool/client'
import type { ClientHook } from '../../shared/client-hooks.ts'
import { PROMPT_TOOL_NS } from '../../shared/namespace.ts'

function registerConfirmation(ctx: Context, preset: string, text: string) {
  const name = 'permission.confirmation.content'
  return ctx.slots.inject(name, () => {
    const content = () => <div style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>{text}</div>
    let release: (() => void) | undefined
    const sync = () => {
      if (ctx.slots.entries(name).some(entry => entry.options.key === preset && entry.component !== content)) {
        release?.()
        release = undefined
      } else {
        // A later owner must win immediately, before the batched slot change notification.
        release ??= ctx.slots.register({ name, key: preset, priority: Number.MAX_VALUE }, content)
      }
    }
    sync()
    const stop = ctx.slots.subscribe(name, sync)
    return () => { stop(); release?.() }
  })
}

export function createHostHookReceiver(ctx: Context, refresh: () => void) {
  let release: (() => void) | undefined
  return (hooks: readonly ClientHook[]) => {
    release?.()
    release = undefined
    if (!hooks.length) return
    release = ctx.effect(function* () {
      const labels = new Map<string, string>()
      const presets = new Set<string>()
      for (const { capability, value } of hooks) {
        if (capability === 'tool.call.annotation' && !labels.has(value.toolName)) labels.set(value.toolName, value.label)
        if (capability === 'permission.confirmation.content' && !presets.has(value.preset)) {
          presets.add(value.preset)
          yield registerConfirmation(ctx, value.preset, value.text)
        }
      }
      if (labels.size) yield ctx.slots.inject('tool.call.annotation', () => ctx.slots.register(
        { name: 'tool.call.annotation', id: PROMPT_TOOL_NS },
        ({ toolName }) => labels.has(toolName) ? <span>{labels.get(toolName)}</span> : null,
      ))
      if (hooks.some(hook => hook.capability === 'command/executed')) {
        yield ctx.on('command/executed', (_, name, result) => {
          if (name === PROMPT_TOOL_NS && result.kind === 'success') refresh()
        })
      }
    })
  }
}
