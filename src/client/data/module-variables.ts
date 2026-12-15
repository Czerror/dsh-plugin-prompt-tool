import type { BridgeRequestMap, BridgeValueMap } from '../../shared/bridge-contract.ts'
import type { ModuleVariableRevisions, ModuleVariableScope, ModuleVariablesSnapshot } from '../../shared/module-variables.ts'
import type { BridgeResult } from './bridge-client.ts'
import type { PromptToolTranslate } from '../locales.ts'
import { deepEqual } from './dirty-state.ts'
import { beginLatest, isLatest, refreshOnly, type DraftPublication } from './resource-track.ts'
import { readPublication, type PublicationFields } from '../../shared/publication.ts'

interface VariablesBaseline extends DraftPublication {
  scope: ModuleVariableScope
  variables: Record<string, string>
  enabled: boolean
  revisions: Partial<ModuleVariableRevisions>
}

export interface VariablesDraft {
  scope: ModuleVariableScope
  variables: Record<string, string>
  enabled: boolean
  baseline?: VariablesBaseline
  snapshot?: ModuleVariablesSnapshot
  loading: boolean
  saving: boolean
  error: string
  latest: number
}

export function createVariablesDraft(scope: ModuleVariableScope): VariablesDraft {
  return { scope, variables: {}, enabled: true, loading: false, saving: false, error: '', latest: 0 }
}

export interface ModuleVariablesView {
  scope: ModuleVariableScope
  values: Record<string, string>
  inherited: Record<string, string>
  enabled: boolean
  loading: boolean
  error: string
  publicationPending: boolean
}

export const variablesDirty = (draft: VariablesDraft): boolean => draft.saving
  || draft.baseline !== undefined && (!deepEqual(draft.variables, draft.baseline.variables)
    || draft.scope === 'module' && draft.enabled !== draft.baseline.enabled)

type Request = (body: BridgeRequestMap['moduleVariables']) => Promise<BridgeResult<BridgeValueMap['moduleVariables']>>

export async function readVariablesDraft(moduleId: string, draft: VariablesDraft, request: Request, t: PromptToolTranslate): Promise<void> {
  const sequence = beginLatest(draft)
  draft.loading = true
  try {
    const result = await request({ scope: draft.scope, expectedModuleId: moduleId })
    if (!isLatest(draft, sequence)) return
    if (!result.ok) throw new Error(result.message ?? result.code ?? t('variables.readFailed'))
    const previous = draft.baseline, next = result.value
    const retainValues = previous !== undefined && !deepEqual(draft.variables, previous.variables)
    const retainEnabled = previous !== undefined && draft.enabled !== previous.enabled
    if (!retainValues) draft.variables = { ...next[draft.scope] }
    if (!retainEnabled) draft.enabled = next.enabled
    draft.baseline = {
      scope: draft.scope, variables: retainValues ? previous.variables : { ...next[draft.scope] },
      enabled: retainEnabled ? previous.enabled : next.enabled,
      revisions: { ...next.revisions,
        [draft.scope]: retainValues ? previous.revisions[draft.scope] : next.revisions[draft.scope],
        settings: retainEnabled ? previous.revisions.settings : next.revisions.settings },
      ...(previous?.publicationPending ? { publicationPending: true, publicationError: previous.publicationError } : {}),
    }
    draft.snapshot = next
    draft.error = ''
  } catch (error) {
    if (isLatest(draft, sequence)) draft.error = error instanceof Error ? error.message : String(error)
  } finally { if (isLatest(draft, sequence)) draft.loading = false }
}

function accepted(baseline: VariablesBaseline, response: PublicationFields) {
  const { publicationPending: _pending, publicationError: _error, ...saved } = baseline
  const publication = readPublication(response)
  if (!publication.pending) return { baseline: saved }
  const error = publication.error === undefined ? {} : { publicationError: publication.error }
  return { baseline: { ...saved, publicationPending: true, ...error }, ...error }
}

export async function retryModuleVariablesPublication(moduleId: string, baseline: VariablesBaseline,
  request: Request,
  t: PromptToolTranslate,
): Promise<{ baseline: VariablesBaseline; publicationError?: string }> {
  if (!baseline.publicationPending) return { baseline }
  const result = await request({ ...refreshOnly(moduleId), scope: baseline.scope })
  if (!result.ok) throw new Error(result.message ?? result.code ?? t('variables.refreshFailed'))
  return accepted(baseline, result.value)
}

export async function saveModuleVariables(moduleId: string, baseline: VariablesBaseline,
  desired: Pick<VariablesBaseline, 'variables' | 'enabled'>,
  request: Request,
  t: PromptToolTranslate,
): Promise<{ baseline: VariablesBaseline; publicationError?: string }> {
  const variables = Object.fromEntries(Object.entries(desired.variables).filter(([key]) => key.trim().length > 0))
  const enabled = desired.enabled
  const valuesChanged = !deepEqual(variables, baseline.variables)
  const enabledChanged = baseline.scope === 'module' && enabled !== baseline.enabled
  if (!valuesChanged && !enabledChanged) return baseline.publicationPending ? retryModuleVariablesPublication(moduleId, baseline, request, t) : { baseline }
  const expectedRevisions = {
    ...(valuesChanged && Object.hasOwn(baseline.revisions, baseline.scope) ? { [baseline.scope]: baseline.revisions[baseline.scope] } : {}),
    ...(enabledChanged && Object.hasOwn(baseline.revisions, 'settings') ? { settings: baseline.revisions.settings } : {}),
  }
  const result = await request({
    scope: baseline.scope,
    expectedModuleId: moduleId,
    ...(Object.keys(expectedRevisions).length === 0 ? {} : { expectedRevisions }),
    ...(valuesChanged ? { variables } : {}), ...(enabledChanged ? { enabled } : {}),
  })
  if (!result.ok) throw Object.assign(new Error(result.message ?? result.code ?? t('variables.saveFailed')), { code: result.code })
  return accepted({
    scope: baseline.scope,
    variables: valuesChanged ? variables : baseline.variables,
    enabled: enabledChanged ? enabled : baseline.enabled,
    revisions: { ...baseline.revisions,
      ...(valuesChanged ? { [baseline.scope]: result.value.revisions[baseline.scope] } : {}),
      ...(enabledChanged ? { settings: result.value.revisions.settings } : {}) },
  }, result.value)
}
