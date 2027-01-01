import { MODULE_NOT_DECLARED, type BridgeRequestMap, type BridgeValueMap } from '../../shared/bridge-contract.ts'
import type { ModuleVariableRevisions, ModuleVariableScope, ModuleVariablesSnapshot } from '../../shared/module-variables.ts'
import type { BridgeResult } from './bridge-client.ts'
import type { RulesDraft } from './rule-drafts.ts'
import type { PromptToolTranslate } from '../locales.ts'
import { deepEqual } from './dirty-state.ts'
import { beginLatest, isLatest, refreshOnly, type DraftPublication } from './resource-track.ts'
import { readPublication, type PublicationFields } from '../../shared/publication.ts'

interface VariablesBaseline extends DraftPublication {
  scope: ModuleVariableScope
  variables: Record<string, string>
  variableGroup?: string
  enabled: boolean
  revisions: Partial<ModuleVariableRevisions>
}

export interface VariableRow {
  readonly id: number
  readonly name: string
  readonly value: string
}

let rowId = 0
export const variableRow = (name = '', value = ''): VariableRow => ({ id: ++rowId, name, value })

export interface VariablesDraft {
  scope: ModuleVariableScope
  rows: VariableRow[]
  variableGroup: string
  savedRows: Map<number, VariableRow>
  enabled: boolean
  baseline?: VariablesBaseline
  inherited?: ModuleVariablesSnapshot['global']
  loading: boolean
  saving: number
  conflict: boolean
  error: string
  latest: number
}

export function createVariablesDraft(scope: ModuleVariableScope): VariablesDraft {
  return { scope, rows: [], variableGroup: '', savedRows: new Map(), enabled: true, loading: false, saving: 0, conflict: false, error: '', latest: 0 }
}

export const emptyModuleVariables = (settings?: string): VariablesBaseline => ({ scope: 'module', variables: {}, enabled: true, revisions: { settings } })

export function variableValues(draft: VariablesDraft, rows = draft.rows) {
  const valid: VariableRow[] = []
  const issues = new Map<number, 'duplicate' | 'unnamed'>()
  const owners = new Map<string, number>()
  for (const { id, name } of rows) {
    const owner = owners.get(name)
    if (!name.trim()) issues.set(id, 'unnamed')
    else if (owner !== undefined) {
      if (draft.savedRows.get(owner)?.name !== name) issues.set(owner, 'duplicate')
      if (draft.savedRows.get(id)?.name !== name) issues.set(id, 'duplicate')
    }
    owners.set(name, id)
  }
  for (const id of issues.keys()) {
    const saved = draft.savedRows.get(id)
    if (saved === undefined) continue
    const replacement = owners.get(saved.name)
    if (replacement !== undefined) issues.set(replacement, 'duplicate')
  }
  for (const row of rows) {
    const entry = issues.has(row.id) ? draft.savedRows.get(row.id) : row
    if (entry) valid.push(entry)
  }
  return { variables: Object.fromEntries(valid.map(row => [row.name, row.value])), valid, issues }
}

export type ModuleVariableSettingsPatch = { enabled: boolean } | { variableGroup: string }

export interface ModuleVariablesView {
  scope: ModuleVariableScope
  rows: VariableRow[]
  variableGroup: string
  savedRows: ReadonlyMap<number, VariableRow>
  issues: ReturnType<typeof variableValues>['issues']
  values: Record<string, string>
  saving: boolean
  conflict: boolean
  changed: boolean
  inherited: Record<string, string>
  enabled: boolean
  loading: boolean
  error: string
  publicationPending: boolean
}

function rowsDirty(draft: VariablesDraft, rows: VariableRow[]): boolean {
  return rows.length !== draft.savedRows.size || rows.some(row => {
    const saved = draft.savedRows.get(row.id)
    return saved?.name !== row.name || saved.value !== row.value
  })
}

export function variablesChanged(draft: VariablesDraft, rows: VariableRow[]): boolean {
  return rowsDirty(draft, rows)
    || draft.scope === 'module' && draft.baseline !== undefined && (draft.enabled !== draft.baseline.enabled
      || draft.variableGroup !== (draft.baseline.variableGroup ?? ''))
}

export const variablesDirty = (draft: VariablesDraft): boolean => draft.saving > 0 || variablesChanged(draft, draft.rows)

const indexRows = (rows: VariableRow[]) => new Map(rows.map(row => [row.id, row]))

type Request = (body: BridgeRequestMap['moduleVariables']) => Promise<BridgeResult<BridgeValueMap['moduleVariables']>>

export async function readVariablesDraft(moduleId: string, draft: VariablesDraft, request: Request, t: PromptToolTranslate, discard = false): Promise<void> {
  const sequence = beginLatest(draft)
  const { rows, enabled, variableGroup } = draft
  draft.loading = true
  try {
    const result = await request({ scope: draft.scope, moduleId })
    if (!isLatest(draft, sequence)) return
    if (discard && (draft.rows !== rows || draft.enabled !== enabled || draft.variableGroup !== variableGroup)) return
    const previous = discard ? undefined : draft.baseline
    if (!result.ok && result.code === MODULE_NOT_DECLARED && draft.scope === 'module' && !previous) {
      Object.assign(draft, createVariablesDraft('module'), { latest: sequence, baseline: emptyModuleVariables(result.settingsRevision), inherited: undefined })
      return
    }
    if (!result.ok) throw new Error(result.message ?? result.code ?? t('variables.readFailed'))
    const next = result.value
    const retainValues = previous !== undefined && rowsDirty(draft, draft.rows)
    const retainEnabled = previous !== undefined && draft.enabled !== previous.enabled && draft.enabled !== next.enabled
    const retainGroup = previous !== undefined && draft.variableGroup !== (previous.variableGroup ?? '')
      && draft.variableGroup !== (next.variableGroup ?? '')
    if (!retainValues && (!previous || !deepEqual(previous.variables, next[draft.scope]))) {
      draft.rows = Object.entries(next[draft.scope]).map(([name, value]) => variableRow(name, value))
      draft.savedRows = indexRows(draft.rows)
    }
    if (!retainEnabled) draft.enabled = next.enabled
    if (!retainGroup) draft.variableGroup = next.variableGroup ?? ''
    draft.baseline = {
      scope: draft.scope, variables: retainValues ? previous.variables : { ...next[draft.scope] },
      variableGroup: retainGroup ? previous.variableGroup : next.variableGroup,
      enabled: retainEnabled ? previous.enabled : next.enabled,
      revisions: { ...next.revisions,
        [draft.scope]: retainValues ? previous.revisions[draft.scope] : next.revisions[draft.scope],
        settings: retainEnabled || retainGroup ? previous.revisions.settings ?? next.revisions.settings : next.revisions.settings },
      ...(draft.baseline?.publicationPending ? { publicationPending: true, publicationError: draft.baseline.publicationError } : {}),
    }
    draft.inherited = next.global
    draft.conflict = false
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
  desired: Pick<VariablesBaseline, 'variables' | 'enabled' | 'variableGroup'>,
  request: Request,
  t: PromptToolTranslate,
  rules?: RulesDraft,
): Promise<{ baseline: VariablesBaseline; publicationError?: string; inherited?: ModuleVariablesSnapshot['global'] }> {
  const variables = Object.fromEntries(Object.entries(desired.variables).filter(([key]) => key.trim().length > 0))
  const enabled = desired.enabled
  const valuesChanged = !deepEqual(variables, baseline.variables)
  const enabledChanged = baseline.scope === 'module' && enabled !== baseline.enabled
  const group = desired.variableGroup?.trim()
  const groupChanged = baseline.scope === 'module' && group !== undefined && group !== (baseline.variableGroup ?? '')
  const settingsChanged = enabledChanged || groupChanged
  if (!valuesChanged && !settingsChanged) return baseline.publicationPending ? retryModuleVariablesPublication(moduleId, baseline, request, t) : { baseline }
  const initial = baseline.scope === 'module' && baseline.revisions.module === undefined
  const settings = baseline.revisions.settings ?? (initial ? rules?.revisions?.settings : undefined)
  const expectedRevisions = {
    ...(initial ? { module: null } : valuesChanged ? { [baseline.scope]: baseline.revisions[baseline.scope] } : {}),
    ...(settingsChanged && settings !== undefined ? { settings } : {}),
  }
  const result = await request({
    scope: baseline.scope,
    moduleId,
    expectedRevisions,
    ...(valuesChanged ? { variables } : {}), ...(enabledChanged ? { enabled } : {}),
    ...(groupChanged ? { variableGroup: group || null } : {}),
  })
  if (!result.ok) throw Object.assign(new Error(result.message ?? result.code ?? t('variables.saveFailed')), { code: result.code })
  if (settingsChanged && rules?.revisions && rules.revisions.settings === settings) {
    rules.revisions = { ...rules.revisions, settings: result.value.revisions.settings }
    if (settings !== result.value.revisions.settings) rules.orderSourceRevision = result.value.revisions.settings
  }
  const variableGroup = groupChanged ? result.value.variableGroup : baseline.variableGroup
  const saved = accepted({
    scope: baseline.scope,
    ...(variableGroup ? { variableGroup } : {}),
    variables: valuesChanged ? variables : baseline.variables,
    enabled: enabledChanged ? enabled : baseline.enabled,
    revisions: { ...baseline.revisions,
      ...(valuesChanged || initial ? { [baseline.scope]: result.value.revisions[baseline.scope] } : {}),
      ...(settingsChanged || initial ? { settings: result.value.revisions.settings } : {}) },
  }, result.value)
  return { ...saved, inherited: result.value.global }
}

export async function saveVariableRows(moduleId: string, draft: VariablesDraft, rows: VariableRow[], enabled: boolean,
  request: Request, t: PromptToolTranslate, rules?: RulesDraft, variableGroup = draft.variableGroup,
): Promise<void> {
  if (!draft.baseline) throw new Error(t('store.modulePending'))
  const { variables, valid } = variableValues(draft, rows)
  const saved = await saveModuleVariables(moduleId, draft.baseline, { variables, enabled, variableGroup }, request, t, rules)
  if (draft.variableGroup === variableGroup) draft.variableGroup = saved.baseline.variableGroup ?? ''
  draft.baseline = saved.baseline
  if (saved.inherited) draft.inherited = saved.inherited
  draft.savedRows = indexRows(valid)
  draft.error = saved.publicationError ?? ''
}
