import type { BridgeRequestMap, BridgeValueMap } from '../../shared/bridge-contract.ts'
import type { ModuleVariableRevisions, ModuleVariableScope, ModuleVariablesSnapshot } from '../../shared/module-variables.ts'
import type { BridgeResult } from './bridge-client.ts'
import { deepEqual } from './dirty-state.ts'
import { beginLatest, isLatest } from './resource-track.ts'
import { readPublication } from '../../shared/publication.ts'

interface VariablesBaseline {
  scope: ModuleVariableScope
  variables: Record<string, string>
  enabled: boolean
  revisions: Partial<ModuleVariableRevisions>
  publicationPending?: boolean
  publicationError?: string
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

export async function readVariablesDraft(moduleId: string, draft: VariablesDraft, request: Request): Promise<void> {
  const sequence = beginLatest(draft)
  draft.loading = true
  try {
    const result = await request({ scope: draft.scope, expectedModuleId: moduleId })
    if (!isLatest(draft, sequence)) return
    if (!result.ok) throw new Error(result.message ?? result.code ?? '变量读取失败')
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

export async function retryModuleVariablesPublication(moduleId: string, baseline: VariablesBaseline,
  request: (body: BridgeRequestMap['moduleVariables']) => Promise<BridgeResult<BridgeValueMap['moduleVariables']>>,
): Promise<{ baseline: VariablesBaseline; publicationError?: string }> {
  const result = await request({ scope: baseline.scope, expectedModuleId: moduleId, refreshOnly: true })
  if (!result.ok) throw new Error(result.message ?? result.code ?? '模板变量刷新失败')
  const { publicationPending: _pending, publicationError: _error, ...saved } = baseline
  const publication = readPublication(result.value)
  if (!publication.pending) return { baseline: saved }
  const baselineWithPending = { ...saved, publicationPending: true, ...(publication.error === undefined ? {} : { publicationError: publication.error }) }
  return { baseline: baselineWithPending, ...(publication.error === undefined ? {} : { publicationError: publication.error }) }
}

export async function saveModuleVariables(moduleId: string, baseline: VariablesBaseline,
  desired: Pick<VariablesBaseline, 'variables' | 'enabled'>,
  request: (body: BridgeRequestMap['moduleVariables']) => Promise<BridgeResult<BridgeValueMap['moduleVariables']>>,
): Promise<{ baseline: VariablesBaseline; publicationError?: string }> {
  const variables = Object.fromEntries(Object.entries(desired.variables).filter(([key]) => key.trim().length > 0))
  const enabled = desired.enabled
  const valuesChanged = !deepEqual(variables, baseline.variables)
  const enabledChanged = baseline.scope === 'module' && enabled !== baseline.enabled
  if (!valuesChanged && !enabledChanged) return baseline.publicationPending ? retryModuleVariablesPublication(moduleId, baseline, request) : { baseline }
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
  if (!result.ok) throw new Error(result.message ?? result.code ?? '模板变量保存失败')
  const publication = readPublication(result.value)
  return { baseline: {
    scope: baseline.scope,
    variables: valuesChanged ? variables : baseline.variables,
    enabled: enabledChanged ? enabled : baseline.enabled,
    revisions: { ...baseline.revisions,
      ...(valuesChanged ? { [baseline.scope]: result.value.revisions[baseline.scope] } : {}),
      ...(enabledChanged ? { settings: result.value.revisions.settings } : {}) },
    ...(publication.pending ? { publicationPending: true, ...(publication.error === undefined ? {} : { publicationError: publication.error }) } : {}),
  }, ...(publication.error === undefined ? {} : { publicationError: publication.error }) }
}
