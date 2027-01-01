import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { createTargetQueue } from '../shared/target-queue.ts'
import { revisionOf } from './module-write.ts'

export interface AssistedLimits { inputTarget: number; outputTokens: number; timeoutMs: number }
const attempt = z.object({ id: z.string(), sessionId: z.string().optional(), message: z.string(), state: z.string(), tokens: z.number(), elapsedMs: z.number(), estimated: z.boolean(), reason: z.string().optional() }).strict()
// v1 仍要求 stopped 字段，旧停用标记不再代表当前状态。
const budget = z.object({ attempts: z.array(attempt), backlog: z.array(z.string()).transform(() => []), notified: z.boolean().transform(() => false), stopped: z.boolean().transform(() => false) }).strict()
const definition = defineDomain({ name: 'prompt_tool_soul_memory_assisted', version: 1, tables: { budgets: domainTable(budget) } })
type AssistedBudget = z.infer<typeof budget>

export async function openAssistedBudget(facility: DomainFacility) {
  const domain = await facility.open(definition), table = domain.table('budgets'), queue = createTargetQueue()
  const empty = (): AssistedBudget => ({ attempts: [], backlog: [], notified: false, stopped: false })
  let active = true
  const pending = new Set<Promise<unknown>>()
  const read = (key: string): AssistedBudget => structuredClone(table.get(revisionOf(key)) ?? empty())
  const mutate = <T>(key: string, update: (value: AssistedBudget) => T): Promise<T> => {
    const work = queue.run(key, async () => {
      if (!active) throw new Error('辅助预算已释放')
      const id = revisionOf(key)
      const prior = table.get(id) ?? empty(), value = structuredClone(prior), result = update(value)
      if (isDeepStrictEqual(prior, value)) return result
      await table.put(id, value)
      return result
    })
    pending.add(work)
    void work.then(() => pending.delete(work), () => pending.delete(work))
    return work
  }
  return {
    read,
    reserve: (key: string, message: string, inputTokens: number, limits: AssistedLimits, sessionId?: string, previousId?: string) => mutate(key, value => {
      if (!message || !Number.isSafeInteger(inputTokens) || inputTokens < 1) throw new Error('辅助预算缺少派遣标识或合法估算')
      if (previousId === undefined) {
        if (value.attempts.some(row => row.message === message)) return { state: 'deferred' as const, reason: '本根用户回合已启动过辅助整理' }
      } else {
        const previous = value.attempts.at(-1)
        if (!previous || previous.id !== previousId || previous.state !== 'published'
          || previous.message !== message || !sessionId || previous.sessionId !== sessionId) {
          return { state: 'deferred' as const, reason: '缺少可续批的已发布预约' }
        }
      }
      const row = { id: randomUUID(), ...(sessionId ? { sessionId } : {}), message, state: 'reserved', tokens: inputTokens + limits.outputTokens, elapsedMs: limits.timeoutMs, estimated: true }
      value.attempts.push(row)
      return { state: 'reserved' as const, id: row.id }
    }),
    settle: (key: string, id: string, state: string, elapsedMs: number, tokens: number | undefined, reason?: string) => mutate(key, value => {
      const row = value.attempts.find(row => row.id === id)
      if (!row || !Number.isFinite(elapsedMs) || elapsedMs < 0) throw new Error('辅助结算缺少预留或合法耗时')
      row.state = state; row.elapsedMs = Math.ceil(elapsedMs)
      if (reason) row.reason = reason
      if (tokens !== undefined && Number.isSafeInteger(tokens) && tokens >= 0) { row.tokens = tokens; row.estimated = false }
    }),
    async dispose() {
      active = false
      await Promise.allSettled(pending)
      await domain.close()
    },
  }
}
