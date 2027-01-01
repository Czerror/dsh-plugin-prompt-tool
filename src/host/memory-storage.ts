import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

export const recorded = z.object({
  operation: z.string(), entryId: z.string(), sessionId: z.string(), seq: z.number(), time: z.number(), version: z.string(),
  rootSessionId: z.string(), rootMessageId: z.string().optional(), pending: z.boolean(),
}).strict()
const publication = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/), version: z.string(), refs: z.array(z.string()),
  archived: z.literal(true).optional(),
}).strict()
export const assessment = z.object({
  decision: z.enum(['adopt', 'candidate']), reason: z.string().trim().min(1).max(2048).optional(),
  unresolved: z.boolean().optional(), counterRefs: z.array(z.string()).max(200).optional(),
}).strict()
export const learning = z.object({
  id: z.string(), text: z.string(), layer: z.string().trim().min(1).max(128),
  state: z.enum(['candidate', 'adopted', 'withdrawn']), refs: z.array(z.string()).min(1),
  assessment: assessment.optional(), previous: z.string().optional(),
  confirmation: z.object({ sessionId: z.string(), revision: z.string() }).strict().optional(),
}).strict()
const binding = z.object({
  directory: z.string(), moduleIdentity: z.string(), assistedIdentity: z.string().optional(), identity: z.string(),
  revision: z.string(), enabled: z.boolean().optional(),
  publications: z.array(publication).optional(), learning: z.array(learning).optional(),
}).strict()

export const definition = defineDomain({ name: 'prompt_tool_module_data', version: 1, tables: { memories: domainTable(binding) } })
export type Binding = z.infer<typeof binding>
