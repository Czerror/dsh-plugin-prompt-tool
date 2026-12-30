import type { CompactRulesSnapshot, RuleDefinition, RuleEdit, RuleRevisions, RulesRequest, RulesSnapshot } from '../../shared/rules.ts'
import { RULE_SETTING_KEYS } from '../../shared/rules.ts'
import { ruleOrderFields, type ModuleConfigOrderEntry, type ModuleConfigOrderPatch } from '../../shared/module-config-order.ts'
import type { BridgeResult } from './bridge-client.ts'
import type { BridgeResponse, BridgeValueMap } from '../../shared/bridge-contract.ts'
import type { FieldDraft, WorkspaceDrafts } from './workspace-drafts.ts'
import type { PromptToolTranslate } from '../locales.ts'
import { deepEqual } from './dirty-state.ts'
import { beginLatest, isLatest, acceptPublication, mergeDraft, isVersionConflict, refreshOnly, type DraftPublication } from './resource-track.ts'

const requiresRead = (result: {code?: string}) => result.code === 'shared-alias' || isVersionConflict(result)

function validSnapshot(value: BridgeValueMap['rules'] | undefined): value is RulesSnapshot {
  return !!value && typeof value === 'object' && 'rules' in value && Array.isArray(value.rules) && value.rules.every(rule => rule && typeof rule.id === 'string' && Array.isArray(rule.then))
    && typeof value.revisions?.rules === 'object' && value.revisions.rules !== null
    && typeof value.revisions.settings === 'string' && typeof value.revisions.variables === 'string'
    && Array.isArray(value.meta?.actions) && Array.isArray(value.meta.predicates)
}

export interface RuleEntry { key: string; previousId: string | null; value: RuleDefinition; deleted?: boolean }
type RuleTarget = string | ReadonlySet<string>
interface RuleSave { target?: RuleTarget; activateRuleId?: string }
export interface RulesDraft extends DraftPublication {
  entries: RuleEntry[]
  saved: RuleDefinition[]
  read: WorkspaceDrafts['readRules']
  fields: Map<string, FieldDraft>
  composing?: Set<string>
  revisions?: RuleRevisions
  settingsSaved: (previous: string, current: string) => void
  definitionRevision?: string
  orderSourceRevision?: string
  meta?: RulesSnapshot['meta']
  remote?: RulesSnapshot
  pending?: { checked: boolean; read: () => Promise<boolean>; entries?: RuleEntry[]; request: RulesRequest; target?: RuleTarget; retryCreate?: () => Promise<boolean> }
  retryCreate?: () => Promise<boolean>
  retrySave?: RuleSave
  loaded: boolean
  invalidated?: 'settings' | 'all'
  busy?: 'read' | 'save'
  saving?: { target?: RuleTarget; done: Promise<void> }
  error?: string
  errorCode?: string
  retry?: 'read' | 'save'
  rulesDeclared?: boolean
  activationPending?: string
  latest: number
  nextKey: number
}
export function invalidateRules(draft: RulesDraft, scope: 'settings' | 'all'): void {
  if (draft.busy === 'read' && !draft.pending) {
    beginLatest(draft)
    draft.busy = undefined
  }
  draft.loaded = false
  draft.invalidated = scope
}
export function getRulesDraft(drafts: WorkspaceDrafts, moduleId: string): RulesDraft {
  let draft = drafts.rules.get(moduleId)
  if (draft === undefined) {
    draft = { entries: [], saved: [], read: drafts.readRules, fields: new Map(), loaded: false, latest: 0, nextKey: 0,
      settingsSaved(previous, current) {
        const baseline = drafts.variables.get(`${moduleId}:module`)?.baseline
        if (baseline?.revisions.settings === previous) baseline.revisions.settings = current
      },
    }
    drafts.rules.set(moduleId, draft)
  }
  return draft
}
export const hasRuleFields = (draft: RulesDraft, key?: string): boolean => [...draft.fields].some(([path, field]) =>
  (key === undefined || path.startsWith(key + ':')) && (field.text !== field.source || !!field.error))
const ruleChanged = (entry: RuleEntry, previous: RuleDefinition | undefined): boolean =>
  entry.deleted ? entry.previousId !== null : previous === undefined || !deepEqual(entry.value, previous)

const targeted = (target: RuleTarget | undefined, key: string): boolean =>
  target === undefined || (typeof target === 'string' ? target === key : target.has(key))

const enabledEntry = (entries: RuleEntry[], id: string) =>
  entries.find(entry => !entry.deleted && entry.value.id === id && entry.value.enabled !== false)

function ruleEdits(draft: RulesDraft, entries: RuleEntry[], changedKeys?: Set<string>): RuleEdit[] {
  const saved = entries.length > 1 ? new Map(draft.saved.map(rule => [rule.id, rule])) : undefined
  return entries.flatMap<RuleEdit>(entry => {
    const previous = entry.previousId === null ? undefined
      : saved ? saved.get(entry.previousId) : draft.saved.find(rule => rule.id === entry.previousId)
    if (!ruleChanged(entry, previous)) return []
    changedKeys?.add(entry.key)
    if (entry.deleted) return [{ previousId: entry.previousId, rule: null }]
    return [{ previousId: entry.previousId, rule: structuredClone(entry.value), settingsChanged: previous === undefined
      || RULE_SETTING_KEYS.some(key => !deepEqual(entry.value[key], previous[key])) }]
  })
}
export function rulesDirty(draft: RulesDraft, target?: RuleTarget): boolean {
  if (typeof target === 'object' && target.size === 0) return false
  const key = typeof target === 'string' ? target : undefined
  if (hasRuleFields(draft, key)) return true
  if (key !== undefined) {
    const entry = draft.entries.find(item => item.key === key)
    return entry !== undefined && ruleChanged(entry, draft.saved.find(rule => rule.id === entry.previousId))
  }
  const saved = new Map(draft.saved.map(rule => [rule.id, rule]))
  return draft.entries.some(entry => targeted(target, entry.key) && ruleChanged(entry, entry.previousId === null ? undefined : saved.get(entry.previousId)))
}
export const canSubmitRules = (draft: RulesDraft, key?: string): draft is RulesDraft & { revisions: RuleRevisions } =>
  draft.loaded && draft.busy === undefined && draft.remote === undefined && draft.pending === undefined && draft.retry !== 'read'
  && draft.revisions !== undefined && !hasRuleFields(draft, key) && !(key === undefined ? draft.composing?.size : draft.composing?.has(key))

export function applyRuleOrder(draft: RulesDraft, change: ModuleConfigOrderPatch['changes'][number],
  entries: readonly ModuleConfigOrderEntry[]): boolean {
  if (draft.definitionRevision !== change.previousDefinitionRevision || !canSubmitRules(draft) || rulesDirty(draft)) return false
  const rank = new Map<string, number>()
  let previousSequence: number | undefined
  for (const entry of entries) {
    if (entry.moduleId !== change.moduleId) continue
    if (entry.sequence === previousSequence) {
      draft.settingsSaved(draft.revisions.settings, change.settingsRevision)
      return false
    }
    previousSequence = entry.sequence
    rank.set(entry.configId, rank.size)
  }
  if (rank.size !== draft.saved.length || draft.saved.some(rule => !rank.has(rule.id))) return false
  draft.saved = draft.saved.toSorted((a, b) => rank.get(a.id)! - rank.get(b.id)!)
  draft.entries = draft.entries.toSorted((a, b) => (rank.get(a.previousId ?? a.value.id) ?? rank.size)
    - (rank.get(b.previousId ?? b.value.id) ?? rank.size))
  draft.settingsSaved(draft.revisions.settings, change.settingsRevision)
  draft.revisions = { ...draft.revisions, settings: change.settingsRevision }
  draft.definitionRevision = change.definitionRevision
  return true
}

function saveBaseline(draft: RulesDraft, snapshot: RulesSnapshot): void {
  draft.saved = structuredClone(snapshot.rules)
  draft.meta = snapshot.meta
  draft.revisions = snapshot.revisions
  draft.definitionRevision = snapshot.definitionRevision
  draft.orderSourceRevision = snapshot.definitionRevision ?? snapshot.revisions.settings
  draft.loaded = true
  draft.rulesDeclared = true
}

function acceptRules(draft: RulesDraft, snapshot: RulesSnapshot): void {
  const keys = new Map(draft.entries.map(entry => [entry.previousId, entry.key]))
  draft.entries = snapshot.rules.map(value => ({ key: keys.get(value.id) ?? `rule-${draft.nextKey++}`, previousId: value.id, value: structuredClone(value) }))
  saveBaseline(draft, snapshot)
  draft.remote = undefined
}
interface RuleEditorDependencies {
  t: PromptToolTranslate
  onUnconfirmed?: () => void
  onRetriedCreate?: (snapshot: RulesSnapshot) => Promise<void>
  request: (body: RulesRequest) => Promise<BridgeResponse<'rules'>>
  enqueue: <T>(moduleId: string, task: () => Promise<T>) => Promise<T>
  isCurrent: () => boolean
  changed: () => void
}
export function createRuleEditor(moduleId: string, draft: RulesDraft, deps: RuleEditorDependencies) {
  const { t } = deps
  const clearFailure = (): void => {
    draft.retry = undefined; draft.retrySave = undefined; draft.error = undefined; draft.errorCode = undefined
  }
  const clearRevertedSave = (): void => {
    const failed = draft.retrySave
    if (!failed || rulesDirty(draft, failed.target)) return
    const target = failed.activateRuleId
    if (target !== undefined && enabledEntry(draft.entries, target)) return
    if (draft.retry === 'read') draft.retrySave = undefined
    else clearFailure()
  }
  const changed = (): void => { clearRevertedSave(); deps.changed() }
  const publication = (snapshot: RulesSnapshot | CompactRulesSnapshot, activateRuleId?: string): void => {
    if ('rules' in snapshot) {
      const pending = draft.activationPending
      const unfinished = pending !== undefined && pending !== activateRuleId
        && snapshot.rules.some(rule => rule.id === pending && rule.enabled !== false)
      draft.activationPending = snapshot.activationPending ?? (unfinished ? pending : undefined)
    }
    acceptPublication(draft, snapshot)
  }
  const conflict = (snapshot: RulesSnapshot): false => {
    draft.errorCode = undefined
    draft.remote = snapshot; draft.retry = 'read'; draft.error = t('rules.conflict'); draft.loaded = true
    return false
  }
  const receive = (snapshot: RulesSnapshot, keepSaveFailure = false): boolean => {
    if (rulesDirty(draft)) {
      if (!deepEqual(snapshot.rules, draft.saved)) return conflict(snapshot)
      draft.revisions = snapshot.revisions; draft.definitionRevision = snapshot.definitionRevision; draft.meta = snapshot.meta
      draft.orderSourceRevision = snapshot.definitionRevision ?? snapshot.revisions.settings
    } else acceptRules(draft, snapshot)
    draft.loaded = true; draft.rulesDeclared = true; draft.remote = undefined
    if (!keepSaveFailure) clearFailure()
    return true
  }
  const acceptSent = (entries: RuleEntry[], snapshot: RulesSnapshot): void => {
    const returned = new Map(snapshot.rules.map(rule => [rule.id, rule]))
    const submitted = new Map(entries.map(entry => [entry.key, entry]))
    const before = new Map(draft.saved.map(rule => [rule.id, rule]))
    const conflicts = new Map<string, RuleDefinition>()
    draft.entries = draft.entries.flatMap(entry => {
      const sent = submitted.get(entry.key)
      if (sent?.deleted) return entry.deleted ? [] : [{ ...entry, previousId: null }]
      const id = sent?.value.id ?? entry.previousId
      const saved = id === null ? undefined : returned.get(id)
      const base = sent?.value ?? (entry.previousId === null ? undefined : before.get(entry.previousId))
      if (!sent && base && !deepEqual(base, saved)) {
        if (ruleChanged(entry, base) || hasRuleFields(draft, entry.key)) {
          conflicts.set(base.id, base)
          returned.delete(base.id)
          return [entry]
        }
        if (!saved) return []
      }
      if (saved === undefined) return [entry]
      returned.delete(saved.id)
      const value = base ? mergeDraft(entry.value, base, saved) : structuredClone(saved)
      return [{ ...entry, previousId: saved.id, value }]
    })
    for (const value of returned.values()) draft.entries.push({ key: `rule-${draft.nextKey++}`, previousId: value.id, value: structuredClone(value) })
    saveBaseline(draft, snapshot)
    if (conflicts.size) {
      draft.saved = draft.saved.filter(rule => !conflicts.has(rule.id)).concat([...conflicts.values()])
      conflict(snapshot)
    }
  }
  const acceptCompactSent = (entries: RuleEntry[], snapshot: CompactRulesSnapshot): void => {
    const sent = entries[0]
    if (!sent || sent.deleted || snapshot.rule.id !== sent.value.id) throw new Error(t('rules.wrongIdentity'))
    const current = draft.entries.find(entry => entry.key === sent.key)
    if (!current) throw new Error(t('rules.missingTarget'))
    if (![snapshot.ruleRevision, snapshot.definitionRevision, snapshot.settingsRevision, snapshot.variablesRevision].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value))) throw new Error(t('rules.invalidRevision'))
    const value = mergeDraft(current.value, sent.value, snapshot.rule)
    const savedId = snapshot.rule.id
    draft.entries = draft.entries.map(entry => entry.key === sent.key ? { ...entry, previousId: savedId, value } : entry)
    draft.saved = draft.saved.map(rule => {
      if (rule.id !== savedId) return rule
      if (draft.revisions?.settings !== snapshot.settingsRevision || !deepEqual(ruleOrderFields(rule), ruleOrderFields(snapshot.rule))) {
        draft.orderSourceRevision = snapshot.definitionRevision
      }
      return structuredClone(snapshot.rule)
    })
    draft.revisions = { ...draft.revisions!, rules: { ...draft.revisions!.rules, [savedId]: snapshot.ruleRevision },
      settings: snapshot.settingsRevision, variables: snapshot.variablesRevision }
    draft.definitionRevision = snapshot.definitionRevision
    draft.meta = snapshot.meta
    draft.loaded = true
  }
  const unknown = (operation: Omit<NonNullable<RulesDraft['pending']>, 'checked' | 'read'>): false => {
    clearFailure()
    draft.pending = { ...operation, checked: false, read: () => reconcile() }
    draft.retry = 'read'
    draft.error = t('rules.saveUnconfirmed')
    if (deps.onUnconfirmed) queueMicrotask(deps.onUnconfirmed)
    return false
  }
  const reconcile = async (manual = false): Promise<boolean> => {
    const pending = draft.pending
    if (!pending || draft.busy || (!manual && pending.checked)) return false
    pending.checked = true
    draft.busy = 'read'; deps.changed()
    try {
      const result = await draft.read(() => deps.request({ expectedModuleId: moduleId }))
      const request = pending.request
      if (request.createRule && ((!result.ok && result.code === 'module-not-declared' && request.expectedRulesAbsent)
        || (result.ok && validSnapshot(result.value) && draft.loaded && deepEqual(result.value.revisions, draft.revisions)))) {
        draft.pending = undefined; draft.retryCreate = pending.retryCreate
        draft.retry = 'save'; draft.error = t('rules.createNotSaved')
        return false
      }
      if (!result.ok || !validSnapshot(result.value)) return false
      const saved = result.value
      const remote = new Map(saved.rules.map(rule => [rule.id, rule]))
      const edits = request.edits ?? []
      if (request.createRule || request.activateRuleId) {
        draft.error = t('rules.createUnconfirmed')
        return false
      }
      const matches = edits.every(({ previousId, rule }) =>
        (previousId === null || previousId === rule?.id || !remote.has(previousId))
        && (rule === null || deepEqual(rule, remote.get(rule.id))))
      if (matches && pending.entries) {
        clearFailure(); draft.pending = undefined
        acceptSent(pending.entries, saved)
        publication(saved)
        return true
      }
      draft.pending = undefined
      draft.retrySave = { target: pending.target, activateRuleId: request.activateRuleId }
      if (deepEqual(saved.revisions, draft.revisions)) {
        draft.retry = 'save'; draft.error = t('rules.canRetry')
        clearRevertedSave()
      } else {
        draft.remote = saved; draft.retry = 'read'; draft.error = t('rules.conflict')
      }
      return false
    } catch { return false }
    finally { draft.busy = undefined; deps.changed() }
  }
  const create = async (request: RulesRequest): Promise<BridgeResult<RulesSnapshot>> => {
    if (draft.pending) return { ok: false, message: draft.error ?? t('rules.savePending') }
    if (draft.busy !== undefined) return { ok: false, code: 'rules-busy', message: t('rules.busy') }
    const operation = { request, retryCreate: async () => {
      const result = await create(request)
      if (result.ok) await deps.onRetriedCreate?.(result.value)
      return result.ok
    } }
    clearFailure()
    draft.busy = 'save'; deps.changed()
    try {
      const result = await deps.enqueue(moduleId, () => deps.request(request))
      if (!result.ok) {
        if (result.code === 'bridge-response-unknown') {
          unknown(operation)
          return { ok: false, message: draft.error }
        }
        draft.errorCode = result.code
        if (requiresRead(result)) draft.retry = 'read'
        draft.error = result.message ?? result.code ?? t('rules.createFailed')
        return result
      }
      const value = result.value
      if (!validSnapshot(value) || !value.rules.some(item => item.id === value.createdRuleId)) {
        unknown(operation)
        return { ok: false, message: draft.error }
      }
      receive(value)
      draft.rulesDeclared = true
      publication(value)
      return { ok: true, value }
    } catch (error) {
      unknown(operation)
      return { ok: false, message: String(error) }
    } finally { draft.retryCreate = undefined; draft.busy = undefined; deps.changed() }
  }
  const load = async (force = false): Promise<boolean> => {
    if (draft.pending) return force ? reconcile(true) : false
    if (!deps.isCurrent() || draft.busy !== undefined) return false
    if (draft.loaded && !force) return true
    if (draft.retry === 'read' && !draft.retrySave && !draft.remote) clearFailure()
    const sequence = beginLatest(draft)
    draft.busy = 'read'; deps.changed()
    const readFailed = (message: string, code?: string): false => {
      draft.retry = 'read'; draft.errorCode = code; draft.error = message
      return false
    }
    try {
      const result = await draft.read(() => isLatest(draft, sequence) && deps.isCurrent()
        ? deps.request({ expectedModuleId: moduleId }) : undefined)
      if (!isLatest(draft, sequence)) return false
      if (!result) {
        if (force && draft.loaded) {
          invalidateRules(draft, 'all')
          deps.changed()
        }
        return false
      }
      if (!result.ok) return readFailed(result.message ?? result.code ?? t('rules.readFailed'), result.code)
      if (!validSnapshot(result.value)) return readFailed(t('rules.invalidRead'))
      // A read reports publication status, not completion of a cross-module activation.
      publication(result.value)
      if (!receive(result.value, !!draft.retrySave)) return false
      if (draft.retry === 'read' && draft.retrySave) {
        draft.retry = 'save'; draft.errorCode = undefined; draft.error = t('rules.saveFailed')
      }
      clearRevertedSave()
      return true
    } catch (error) { return isLatest(draft, sequence) && readFailed(String(error)) }
    finally { if (isLatest(draft, sequence)) { draft.busy = undefined; deps.changed() } }
  }
  const patch = (key: string, value: RuleDefinition): void => {
    draft.entries = draft.entries.map(entry => entry.key === key ? { ...entry, value } : entry)
    changed()
  }
  const setEnabled = (keys: ReadonlySet<string>, enabled: boolean): void => {
    let updated = false
    const entries = draft.entries.map(entry => {
      if (entry.deleted || !keys.has(entry.key) || (entry.value.enabled !== false) === enabled) return entry
      updated = true
      return { ...entry, value: { ...entry.value, enabled } }
    })
    if (updated) {
      draft.entries = entries
      changed()
    }
  }
  const add = (value: RuleDefinition): string => {
    const key = `rule-${draft.nextKey++}`
    draft.entries = [...draft.entries, { key, previousId: null, value: structuredClone(value) }]
    changed(); return key
  }
  const remove = (key: string): void => {
    draft.entries = draft.entries.map(entry => entry.key === key ? { ...entry, deleted: true } : entry)
    for (const name of draft.fields.keys()) if (name.startsWith(`${key}:`)) draft.fields.delete(name)
    changed()
  }
  const retryPublication = async (): Promise<boolean> => {
    if (!deps.isCurrent() || !draft.loaded || draft.busy !== undefined || draft.pending || draft.retry === 'read' || draft.remote
      || draft.activationPending !== undefined || !draft.publicationPending) return false
    draft.busy = 'save'; deps.changed()
    try {
      const result = await deps.enqueue(moduleId, () =>
        deps.request(refreshOnly(moduleId, { expectedDefinitionRevision: draft.definitionRevision })))
      if (result.ok) {
        if (!validSnapshot(result.value)) {
          clearFailure()
          draft.retry = 'read'; draft.error = t('rules.invalidPublication'); return false
        }
        receive(result.value, draft.retry === 'save'); publication(result.value)
      } else if (requiresRead(result)) {
        clearFailure()
        draft.retry = 'read'
        draft.errorCode = result.code
        draft.error = result.message ?? result.code
        return false
      }
      if (!result.ok) {
        draft.publicationError = result.message ?? result.code ?? t('rules.publishFailed')
        return false
      }
      return !draft.publicationPending
    } catch (error) { draft.publicationError = String(error); return false }
    finally { draft.busy = undefined; deps.changed() }
  }
  const submit = async ({ activateRuleId, target }: RuleSave = {}): Promise<boolean> => {
    if (!deps.isCurrent()) return false
    const key = typeof target === 'string' ? target : undefined
    if (key !== undefined && draft.saving) {
      const requested = draft.entries.find(entry => entry.key === key)
      while (draft.saving) await draft.saving.done
      const current = draft.entries.find(entry => entry.key === key)
      if (!requested || !current || !deepEqual(current.value, requested.value) || current.deleted !== requested.deleted) return false
    }
    let validationKey = key
    if (activateRuleId !== undefined && typeof target === 'object' && target.size === 0) {
      const winner = enabledEntry(draft.entries, activateRuleId)
      if (winner?.previousId !== activateRuleId) return false
      validationKey = winner.key
    }
    if (!canSubmitRules(draft, validationKey)) return false
    const retryTarget = draft.retrySave?.target
    if (key !== undefined && retryTarget && typeof retryTarget !== 'string' && retryTarget.has(key)) return false
    const selected = target === undefined ? draft.entries : draft.entries.filter(entry => targeted(target, entry.key))
    if (activateRuleId === undefined) {
      const failed = draft.retrySave?.activateRuleId
      if (key !== undefined && failed !== undefined && enabledEntry(selected, failed)) return false
      if (draft.activationPending !== undefined && enabledEntry(selected, draft.activationPending)) {
        if (key !== undefined) return false
        activateRuleId = draft.activationPending
      }
    }
    const changedKeys = target === undefined ? new Set<string>() : undefined
    const edits = ruleEdits(draft, selected, changedKeys)
    const expectedRevisions: Partial<RuleRevisions> = { rules: Object.fromEntries(edits.flatMap(edit =>
      edit.previousId === null ? [] : [[edit.previousId, draft.revisions!.rules[edit.previousId]!]])) }
    const writesSettings = activateRuleId !== undefined || edits.some(edit => edit.settingsChanged || edit.previousId === null
      || edit.rule === null || edit.previousId !== edit.rule.id)
    if (edits.length === 0 && activateRuleId === undefined) return target === undefined && draft.publicationPending ? retryPublication() : true
    target ??= changedKeys
    const entries = structuredClone(selected)
    const completed = Promise.withResolvers<void>()
    draft.saving = { target, done: completed.promise }
    const compactEdit = activateRuleId === undefined && key !== undefined
      && edits.length === 1 && edits[0]!.previousId !== null && edits[0]!.rule !== null
      && edits[0]!.previousId === edits[0]!.rule.id && edits[0]!.settingsChanged !== true
    const request = { expectedModuleId: moduleId, expectedRevisions, edits, ...(activateRuleId === undefined ? {} : { activateRuleId }),
      ...(compactEdit ? { compactEdit: true as const, baseDefinitionRevision: draft.definitionRevision } : {}) }
    draft.busy = 'save'
    if (!draft.retrySave || draft.retrySave.target === target || selected.some(entry => targeted(draft.retrySave?.target, entry.key))) clearFailure()
    deps.changed()
    try {
      const result = await deps.enqueue(moduleId, () => {
        if (writesSettings) expectedRevisions.settings = draft.revisions.settings
        return deps.request(request)
      })
      if (!result.ok) {
        if (result.code === 'bridge-response-unknown') return unknown({ request, entries, target })
        clearFailure()
        draft.retry = requiresRead(result) ? 'read' : 'save'
        draft.errorCode = result.code
        draft.retrySave = { target: edits.length ? target : new Set<string>(), activateRuleId }
        draft.error = result.message ?? result.code ?? t('rules.saveFailed')
        clearRevertedSave()
        return false
      }
      const value = result.value
      if (compactEdit && value && typeof value === 'object' && 'rule' in value && value.rule?.id === edits[0]!.rule!.id
        && typeof value.definitionRevision === 'string' && typeof value.ruleRevision === 'string'
        && typeof value.settingsRevision === 'string' && typeof value.variablesRevision === 'string') {
        acceptCompactSent(entries, value)
      } else if (validSnapshot(value)) {
        if (expectedRevisions.settings !== undefined) draft.settingsSaved(expectedRevisions.settings, value.revisions.settings)
        acceptSent(entries, value)
      } else return unknown({ request, entries, target })
      publication(value, activateRuleId)
      return !draft.publicationPending
    } catch {
      return unknown({ request, entries, target })
    }
    finally {
      draft.saving = undefined; completed.resolve()
      draft.busy = undefined; deps.changed()
    }
  }
  const submitRule = (key: string, options?: { activateRuleId?: string }): Promise<boolean> => submit({ ...options, target: key })
  const move = async (key: string, path: string, index: number, offset: -1 | 1): Promise<boolean> => {
    if (!deps.isCurrent() || !draft.loaded || draft.busy !== undefined || draft.remote !== undefined
      || draft.retry === 'read' || !draft.revisions || hasRuleFields(draft) || draft.composing?.size) return false
    const entry = draft.entries.find(item => item.key === key && !item.deleted)
    if (entry === undefined || !path.startsWith(`${key}:`)) return false
    const value = structuredClone(entry.value)
    let list: unknown = value
    for (const part of path.slice(key.length + 1).split(':')) {
      if (list === null || typeof list !== 'object' || !Object.hasOwn(list, part)) return false
      list = (list as Record<string, unknown>)[part]
    }
    const target = index + offset
    if (!Array.isArray(list) || !Number.isInteger(index) || index < 0 || index >= list.length || target < 0 || target >= list.length) return false
    ;[list[index], list[target]] = [list[target], list[index]]
    const prefixes = [`${path}:${index}`, `${path}:${target}`]
    for (const name of draft.fields.keys()) if (prefixes.some(prefix => name === prefix || name.startsWith(prefix + ':'))) draft.fields.delete(name)
    patch(key, value)
    return submit()
  }
  const setComposing = (key: string, active: boolean): void => {
    draft.composing ??= new Set()
    if (active) draft.composing.add(key); else draft.composing.delete(key)
  }
  const discard = (): void => {
    if (draft.busy !== undefined) return
    const readRequired = draft.retry === 'read' || draft.pending !== undefined
    clearFailure()
    draft.retryCreate = undefined
    draft.pending = undefined
    if (draft.remote !== undefined) {
      publication(draft.remote)
      acceptRules(draft, draft.remote)
    }
    else if (draft.meta && draft.revisions) {
      acceptRules(draft, { rules: draft.saved, meta: draft.meta, revisions: draft.revisions, definitionRevision: draft.definitionRevision })
      if (readRequired) { draft.retry = 'read'; draft.error = t('rules.readBeforeRetry') }
    }
    draft.fields.clear(); changed()
  }
  const retryKind = (): 'read' | 'save' | 'publish' => draft.retry === 'read' || draft.remote !== undefined ? 'read'
    : draft.retry === 'save' || draft.activationPending !== undefined || draft.retryCreate ? 'save'
      : draft.publicationPending ? 'publish' : draft.loaded && rulesDirty(draft) ? 'save' : 'read'
  const retry = async (): Promise<boolean> => {
    if (draft.pending) return reconcile(true)
    const kind = retryKind()
    if (kind === 'read') return load(true)
    if (kind === 'publish') return retryPublication()
    if (draft.retryCreate) return draft.retryCreate()
    if (draft.retrySave) return submit(draft.retrySave)
    const activateRuleId = draft.activationPending
    if (activateRuleId !== undefined) return submit({ activateRuleId, target: new Set() })
    return submit()
  }
  return { load, reconcile, patch, setEnabled, move, setComposing, add, remove,
    create: (rule: RuleDefinition, rulesDeclared?: boolean) => create({ expectedModuleId: moduleId, createRule: structuredClone(rule),
      ...(draft.rulesDeclared !== true && rulesDeclared === false ? { expectedRulesAbsent: true as const } : {}) }),
    submit, submitRule, retryPublication, discard, changed, retry, get retryKind() { return retryKind() } }
}
export type RuleEditor = ReturnType<typeof createRuleEditor>
