type SessionOwner = { session?: object; agent?: { session?: object } }
type SessionEvent = { data?: unknown }
type Subscribe = (observe: (session: object, event: SessionEvent) => void) => () => void

interface Usage {
  turn: number | undefined
  used: number
}

export class TurnLimits {
  private readonly turns = new WeakMap<object, number>()
  private readonly counts = new Map<string, WeakMap<object, Usage>>()

  private readonly subscribe: Subscribe

  constructor(subscribe: Subscribe) {
    this.subscribe = subscribe
  }

  private unsubscribe?: () => void

  private observe = (session: object, event: SessionEvent): void => {
    const turn = (event?.data as { turn?: number } | undefined)?.turn
    if (!session || typeof turn !== 'number' || !Number.isFinite(turn)) return
    if ((this.turns.get(session) ?? -1) < turn) this.turns.set(session, turn)
  }

  bind(key: string, limit: number) {
    const counts = this.counts.get(key) ?? new WeakMap<object, Usage>()
    this.counts.set(key, counts)
    this.unsubscribe ??= this.subscribe(this.observe)
    return {
      take: (subject: SessionOwner) => {
        const session = subject?.session ?? subject?.agent?.session
        if (!session) return true
        const turn = this.turns.get(session)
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

  retain(activeKeys: ReadonlySet<string>): void {
    for (const key of this.counts.keys()) if (!activeKeys.has(key)) this.counts.delete(key)
    if (this.counts.size !== 0 || this.unsubscribe === undefined) return
    this.unsubscribe()
    this.unsubscribe = undefined
  }
}
