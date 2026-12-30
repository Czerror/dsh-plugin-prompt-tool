import type { ProjectionSnapshot } from '@deepseek-ai/dsh-session-projection'
import type { ConditionInput, Fields, Predicate } from '../compile/condition-tree.ts'
import type { ConditionContext } from './index.ts'
import { record } from '../registry/definitions.ts'
import { sessionOf } from './subject.ts'
import { UNAVAILABLE } from './availability.ts'

export const AUTO_REVIEW_KINDS = ['reviewed', 'exempt', 'failed']

function projection(context: ConditionContext, input: ConditionInput, key: 'admitting' | 'autoReview') {
  const session = sessionOf(input)
  if (!session?.id || context.agent && context.agent.session !== session) return
  try {
    const service = context.ctx?.get('sessionProjections')
    if (!record(service) || typeof service.getProjections !== 'function') return
    const snapshot: ProjectionSnapshot = service.getProjections(session, [key])
    // A stopped projection still serves its last accepted value.
    if ('error' in snapshot || snapshot.meta[key]?.error !== false) return
    const values: Record<string, unknown> = snapshot.values
    const view = values[key]
    return record(view) ? view : undefined
  } catch {
    return undefined
  }
}

export function createAdmittingPredicate({ present }: Fields, context: ConditionContext): Predicate {
  if (typeof present !== 'boolean') throw new TypeError('predicates: admitting.present must be a boolean')
  const predicate: Predicate = input => {
    const messages = projection(context, input, 'admitting')?.admitting
    return Array.isArray(messages) ? (messages.length > 0) === present : UNAVAILABLE
  }
  predicate.kind = 'admitting'
  return predicate
}

export function createAutoReviewPredicate({ kind }: Fields, context: ConditionContext): Predicate {
  if (!AUTO_REVIEW_KINDS.some(value => value === kind)) throw new TypeError('predicates: invalid autoReview.kind')
  const predicate: Predicate = input => {
    const responses = projection(context, input, 'autoReview')?.responses
    const latest = Array.isArray(responses) ? responses.at(-1)?.kind : undefined
    return AUTO_REVIEW_KINDS.includes(latest) ? latest === kind : UNAVAILABLE
  }
  predicate.kind = 'autoReview'
  return predicate
}
