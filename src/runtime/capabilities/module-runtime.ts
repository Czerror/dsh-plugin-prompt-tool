import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { RuleSoulReminder } from '../../../engine/rule-runtime.mjs'
import { SOUL_SELF_SERVICE } from '../../../engine/service-names.mjs'

export interface ModuleRuntimeHooks {
  reminder: RuleSoulReminder
  readValue(id: string, key: string, agent: Agent, signal?: AbortSignal): string | undefined
  attached(id: string, agent: Agent, boundary: number): Promise<void>
  detached(id: string, agent: Agent): void
  withEvidence<T>(ids: readonly string[], agent: Agent, signal: AbortSignal | undefined, invoke: () => Promise<T>): Promise<T>
}

export function moduleRuntimeOf(ctx: Context, warnOnce: (message: string) => void) {
  const current = () => ctx.get(SOUL_SELF_SERVICE) as ModuleRuntimeHooks | undefined
  return {
    runtimeValue: (id: string, key: string, agent: Agent, signal?: AbortSignal) => current()?.readValue(id, key, agent, signal),
    ruleOptions: () => ({ soulReminder: current()?.reminder }),
    update(agent: Agent, previous: readonly string[], next: readonly string[]) {
      const hooks = current()
      if (!hooks) return
      for (const id of previous) if (!next.includes(id)) hooks.detached(id, agent)
      const added = next.filter(id => !previous.includes(id))
      if (!added.length) return
      const boundary = typeof agent.session.readonlyView === 'function' ? agent.session.readonlyView().seq - 1
        : agent.session.snapshotEvents().reduce((max, event) => Math.max(max, event.seq), -1)
      for (const id of added) {
        void hooks.attached(id, agent, boundary).catch(error => warnOnce(`模块参与界线登记失败：${String(error)}`))
      }
    },
    withEvidence<T>(ids: readonly string[], agent: Agent, signal: AbortSignal | undefined, invoke: () => Promise<T>) {
      const hooks = current()
      return hooks ? hooks.withEvidence(ids, agent, signal, invoke) : invoke()
    },
  }
}
