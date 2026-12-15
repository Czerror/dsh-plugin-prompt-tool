import { deepEqual } from './dirty-state.ts'
import { readPublication, type PublicationFields } from '../../shared/publication.ts'

export type Publication = ReturnType<typeof readPublication>
export type DraftPublication = Pick<PublicationFields, 'publicationPending' | 'publicationError'>

const conflicts = new Set(['SETTINGS_CONFLICT', 'module-changed', 'rules-conflict', 'module-name-conflict', 'module-variables-conflict', 'module-capability-conflict'])

export function isVersionConflict(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' && conflicts.has(error.code)
}

export function refreshOnly(expectedModuleId: string, revision?: { expectedRevision?: string; expectedDefinitionRevision?: string }) {
  return {
    expectedModuleId, refreshOnly: true as const,
    ...(revision?.expectedRevision === undefined ? {} : { expectedRevision: revision.expectedRevision }),
    ...(revision?.expectedDefinitionRevision === undefined ? {} : { expectedDefinitionRevision: revision.expectedDefinitionRevision }),
  }
}

export function mergeDraft<T extends object>(local: T, base: T, incoming: T): T {
  const merged = structuredClone(incoming)
  for (const key of new Set([...Object.keys(base), ...Object.keys(local)])) {
    const field = key as keyof T
    if (deepEqual(local[field], base[field])) continue
    if (Object.hasOwn(local, field)) merged[field] = structuredClone(local[field])
    else delete merged[field]
  }
  return merged
}

export function acceptPublication(draft: DraftPublication, response: PublicationFields): Publication {
  const publication = readPublication(response)
  draft.publicationPending = publication.pending
  draft.publicationError = publication.error
  return publication
}

export function pendingPublication(state?: Publication) {
  return state?.pending ? state : undefined
}

interface LatestSequence {
  latest: number
}

export function beginLatest(holder: LatestSequence): number {
  return ++holder.latest
}

export function isLatest(holder: LatestSequence, seq: number): boolean {
  return seq === holder.latest
}
