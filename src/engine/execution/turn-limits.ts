import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'

type SessionOwner = { session?: Agent['session']; agent?: Agent }

interface Usage {
  turn: number | undefined
  used: number
}

export function createTurnBudget(ctx: Context, limit: number, counts = new WeakMap<object, Usage>()) {
  return {
    take: (subject: SessionOwner) => {
      const session = subject?.session ?? subject?.agent?.session
      if (!session) return true
      const turn = ctx.get('agents')?.turnBoundaryOf(session).lastTurn
      let usage = counts.get(session)
      if (usage === undefined || usage.turn !== turn) {
        usage = { turn, used: 0 }
        counts.set(session, usage)
      }
      if (usage.used >= limit) return false
      usage.used++
      return true
    },
  }
}

export class TurnLimits {
  private readonly counts = new Map<string, WeakMap<object, Usage>>()
  private readonly ctx: Context

  constructor(ctx: Context) {
    this.ctx = ctx
  }

  bind(key: string, limit: number) {
    const counts = this.counts.get(key) ?? new WeakMap<object, Usage>()
    this.counts.set(key, counts)
    return createTurnBudget(this.ctx, limit, counts)
  }

  retain(activeKeys: ReadonlySet<string>): void {
    for (const key of this.counts.keys()) if (!activeKeys.has(key)) this.counts.delete(key)
  }
}
