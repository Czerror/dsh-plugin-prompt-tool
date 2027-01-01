import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

export const recorded = z.object({ operation: z.string(), entryId: z.string(), sourceId: z.string(), sessionId: z.string(), seq: z.number(), time: z.number(), version: z.string(), rootSessionId: z.string(), rootMessageId: z.string().optional(), pending: z.boolean() }).strict()
const publication = z.object({ id: z.string(), path: z.string(), version: z.string(), roots: z.array(z.string()).optional(), rootVersions: z.array(z.string()).optional(), refs: z.array(z.string()) }).strict()
export const assessment = z.object({ decision: z.enum(['adopt', 'candidate']), reason: z.string().trim().min(1).max(2048).optional(), unresolved: z.boolean().optional(), counterRefs: z.array(z.string()).max(200).optional() }).strict()
export const learning = z.object({ id: z.string(), text: z.string(), layer: z.string().trim().min(1).max(128), sourceId: z.string(), sourceVersion: z.string().optional(), state: z.enum(['candidate', 'adopted', 'forgotten', 'withdrawn']), evidence: z.array(z.object({ id: z.string(), version: z.string() }).strict()).optional(), roots: z.array(z.string()).optional(), refs: z.array(z.string()).optional(), assessment: assessment.optional(), previous: z.string().optional(), confirmation: z.object({ sessionId: z.string(), revision: z.string() }).strict().optional(), inactiveReason: z.string().optional() }).strict()
const binding = z.object({
  directory: z.string(), moduleIdentity: z.string(), assistedIdentity: z.string().optional(), identity: z.string(), revision: z.string(), generation: z.string(),
  continuity: z.object({ enabled: z.boolean(), enabledAt: z.number(), generation: z.string() }).strict().optional(),
  processed: z.array(z.string()).optional(),
  records: z.array(recorded).optional(), publications: z.array(publication).optional(), learning: z.array(learning).optional(),
  // 旧状态仅保留撤回标记，首次更新时丢弃登记明细。
  histories: z.array(z.object({ id: z.string(), revoked: z.boolean() })).optional(),
  legacy: z.boolean().optional(),
  excluded: z.array(z.string()).optional(),
})
export const definition = defineDomain({ name: 'prompt_tool_soul_memory', version: 1, tables: { memories: domainTable(binding) } })
export type Binding = z.infer<typeof binding>
export type ContinuityState = Pick<Binding, 'continuity'>
