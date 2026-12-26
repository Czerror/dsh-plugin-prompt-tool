import { deepEqual } from './dirty-state.ts'
import type { DraftPublication } from './resource-track.ts'
import type { ParamSnapshot } from './param-overrides.ts'
import { rulesDirty, type RulesDraft } from './rule-drafts.ts'
import { variablesDirty, type VariablesDraft } from './module-variables.ts'
import { CapabilityEditor } from './capability-editor.ts'

export interface FieldDraft {
  source: string
  text: string
  error: string
}

export interface ParamEntry extends DraftPublication {
  values: ParamSnapshot
  baseline: ParamSnapshot
  loaded: boolean
  pending: number
}

export function paramsDirty(entry: ParamEntry): boolean {
  return entry.pending > 0 || !deepEqual(entry.values, entry.baseline)
}

export const cleared = <T,>(fields: Map<string, T>, prefix: string): void => { for (const key of fields.keys()) if (key === prefix || key.startsWith(prefix + ':')) fields.delete(key) }

export type ToolDraft = Record<string, unknown>

export interface ToolsEditorDraft extends DraftPublication {
  revision?: string
  remote?: { tools: ToolDraft[]; revision?: string } | null
  replaced?: boolean
  refresh?: () => void
  tools: Record<string, unknown>[]
  saved: Record<string, unknown>[]
  selected?: number
  fields: Map<ToolDraft, Map<string, FieldDraft>>
  loaded: boolean
  error: string
  saveError?: string
  saving: boolean
  latest: number
}

export function capabilityEditor(drafts: WorkspaceDrafts, moduleId: string): CapabilityEditor {
  let editor = drafts.capabilities.get(moduleId)
  if (!editor) {
    editor = new CapabilityEditor()
    drafts.capabilities.set(moduleId, editor)
  }
  return editor
}

export interface WorkspaceDrafts {
  params: Map<string, ParamEntry>
  capabilities: Map<string, CapabilityEditor>
  rules: Map<string, RulesDraft>
  readRules: <T>(read: () => T | Promise<T>) => Promise<T>
  tools: Map<string, ToolsEditorDraft>
  variables: Map<string, VariablesDraft>
  expanded: Map<string, boolean>
  fields: Map<string, FieldDraft>
}

const MAX_RULE_READS = 2

export function createWorkspaceDrafts(): WorkspaceDrafts {
  let active = 0
  const waiting: Array<() => void> = []
  async function readRules<T>(read: () => T | Promise<T>): Promise<T> {
    if (active < MAX_RULE_READS) active++
    else await new Promise<void>(resume => waiting.push(resume))
    try { return await read() }
    finally {
      const next = waiting.shift()
      if (next) next()
      else active--
    }
  }
  return { params: new Map(), rules: new Map(), readRules, tools: new Map(), capabilities: new Map(),
    variables: new Map(), fields: new Map(), expanded: new Map() }
}

export function hasToolFields(tools: ToolsEditorDraft): boolean {
  for (const fields of tools.fields.values()) {
    for (const field of fields.values()) if (field.text !== field.source || field.error) return true
  }
  return false
}

export function toolsDirty(tools: ToolsEditorDraft): boolean {
  return tools.saving || tools.remote !== undefined || !deepEqual(tools.tools, tools.saved)
    || hasToolFields(tools)
}

export function poolDirty(drafts: WorkspaceDrafts, moduleId: string): boolean {
  const owner = (key: string): boolean => key.startsWith(`${moduleId}:`)
  const rules = drafts.rules.get(moduleId)
  const tools = drafts.tools.get(moduleId)
  const capabilities = drafts.capabilities.get(moduleId)
  const params = drafts.params.get(moduleId)
  return capabilities?.draft !== undefined || capabilities?.writing !== undefined
    || (params !== undefined && paramsDirty(params))
    || (rules !== undefined && (rules.busy === 'save' || rules.pending !== undefined || rulesDirty(rules)))
    || (tools !== undefined && toolsDirty(tools))
    || [...drafts.variables].some(([key, draft]) => owner(key) && variablesDirty(draft))
    || [...drafts.fields].some(([key, field]) => owner(key) && (field.text !== field.source || field.error.length > 0))
}
