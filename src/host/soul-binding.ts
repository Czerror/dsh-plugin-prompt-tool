import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

const history = z.object({ id: z.string(), sessionId: z.string(), seqs: z.array(z.number()), versions: z.array(z.string()), revoked: z.boolean(), automatic: z.boolean().optional() }).strict()
const participation = z.object({ sessionId: z.string(), boundary: z.number(), cursor: z.number(), generation: z.string(), parent: z.string().optional(), recordBoundary: z.number().optional(), grants: z.array(z.string()), evidenceGrants: z.array(z.string()).optional(), evidenceBoundary: z.number().optional(), rootSessionId: z.string(), rootMessageId: z.string().optional() }).strict()
export const recorded = z.object({ operation: z.string(), entryId: z.string(), sourceId: z.string(), sessionId: z.string(), seq: z.number(), time: z.number(), version: z.string(), rootSessionId: z.string(), rootMessageId: z.string().optional(), pending: z.boolean() }).strict()
const publication = z.object({ id: z.string(), path: z.string(), version: z.string(), roots: z.array(z.string()), rootVersions: z.array(z.string()), refs: z.array(z.string()) }).strict()
export const assessment = z.object({ decision: z.enum(['adopt', 'candidate']), reason: z.string().trim().min(1).max(2048), unresolved: z.boolean(), counterRefs: z.array(z.string()).max(200) }).strict()
export const learning = z.object({ id: z.string(), text: z.string(), layer: z.enum(['expression', 'judgment', 'experience', 'core', 'locked']), sourceId: z.string(), sourceVersion: z.string(), state: z.enum(['candidate', 'adopted', 'forgotten', 'withdrawn']), evidence: z.array(z.object({ id: z.string(), version: z.string() }).strict()).optional(), roots: z.array(z.string()).optional(), refs: z.array(z.string()).optional(), assessment: assessment.optional(), previous: z.string().optional(), confirmation: z.object({ sessionId: z.string(), revision: z.string() }).strict().optional(), inactiveReason: z.string().optional() }).strict()
const binding = z.object({
  directory: z.string(), moduleIdentity: z.string(), assistedIdentity: z.string().optional(), identity: z.string(), revision: z.string(), generation: z.string(),
  histories: z.array(history).optional(), continuity: z.object({ enabled: z.boolean(), enabledAt: z.number(), generation: z.string() }).strict().optional(),
  participants: z.array(participation).optional(), records: z.array(recorded).optional(), publications: z.array(publication).optional(), learning: z.array(learning).optional(),
  pendingWrite: z.object({ generation: z.string(), proof: z.string() }).strict().optional(),
}).strict()
export const definition = defineDomain({ name: 'prompt_tool_soul_memory', version: 1, tables: { memories: domainTable(binding) } })
export const conflictDefinition = defineDomain({ name: 'prompt_tool_soul_memory_conflicts', version: 1, tables: { conflicts: domainTable(z.literal(true)) } })
export type Binding = z.infer<typeof binding>
export type History = z.infer<typeof history>
export type ContinuityState = Pick<Binding, 'participants' | 'continuity' | 'histories'>
