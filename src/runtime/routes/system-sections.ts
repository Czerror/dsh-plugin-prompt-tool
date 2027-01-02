import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AssembledSection } from '@deepseek-ai/dsh-system-prompt'
import { lastSystemSections, sectionPreview } from '../../engine/sections.ts'
import { redactCredentials } from '../../host/redact-credentials.ts'
import type { BridgeHandlers } from '../bridge-routes.ts'
import { isSessionId } from './diagnostics.ts'

const previewLimit = 64 * 1024

async function registeredSections(ctx: Context, agent?: Agent, name?: string) {
  const request = { scope: agent, agent, [sectionPreview]: name }
  let sections: readonly AssembledSection[] = []
  // 只截取这次无会话装配的注册原文，避免预览触发替换规则。
  const off = ctx.on('system-prompt/assemble', async (presentation, context, next) => {
    if (context !== request) return next()
    sections = presentation.sections
    return presentation
  }, { global: true, prepend: true })
  try {
    await ctx.systemPrompt.assemble(request)
    return sections
  } finally { off() }
}

export function systemSectionRoutes(ctx: Context) {
  return {
    systemSections: async tx => {
      const { sessionId, name } = tx.record
      if (sessionId !== undefined && !isSessionId(sessionId)
        || name !== undefined && (typeof name !== 'string' || !name.trim())) {
        tx.write(400, { ok: false, code: 'bridge-request-invalid', message: '会话 ID 或系统段名无效' })
        return
      }
      const current = () => {
        if (sessionId === undefined) return
        const agent = ctx.get('agents')?.get(sessionId)
        return agent?.session.id === sessionId ? agent : undefined
      }
      try {
        const agent = current()
        const sections = await registeredSections(ctx, agent, name)
        if (agent !== current()) {
          tx.write(409, { ok: false, code: 'section-session-changed', message: '会话已变化，请重新选择' })
          return
        }
        const entries = new Map<string, string>()
        for (const item of sections) {
          if (!item.retire) entries.set(item.name, item.text)
        }
        const recent = agent && lastSystemSections(ctx, agent.session)
        const keys = new Set(entries.keys())
        if (recent) for (const key of recent.keys()) keys.add(key)
        const names = [...keys].filter(key => redactCredentials(key) === key)
        let section
        if (name && names.includes(name) && (!sessionId || agent)) {
          const original = recent?.get(name) ?? entries.get(name) ?? ''
          const safe = redactCredentials(original)
          section = { text: safe.slice(0, previewLimit), redacted: safe !== original, truncated: safe.length > previewLimit,
            recent: original !== entries.get(name) }
        }
        tx.write(200, { ok: true, value: { names, sessionActive: !!agent, section } })
      } catch {
        tx.write(503, { ok: false, code: 'system-sections-unavailable', message: '当前系统段不可用，请重试或手动输入' })
      }
    },
  } satisfies BridgeHandlers
}
