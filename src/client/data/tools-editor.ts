import { hasToolFields, toolsDirty, type ToolsEditorDraft, type ToolDraft, type WorkspaceDrafts } from './workspace-drafts.ts'
import type { PromptToolTranslate } from '../locales.ts'
import type { DraftsPort } from './store-ports.ts'
import { MODULE_NOT_DECLARED, type BridgeRequestMap, type BridgeValueMap } from '../../shared/bridge-contract.ts'
import { bridgeCall, errorMessage, type BridgeResult } from './bridge-client.ts'
import { acceptPublication, beginLatest, isLatest, refreshOnly } from './resource-track.ts'

export const createToolsEditorDraft = (): ToolsEditorDraft => ({
  tools: [], saved: [], fields: new Map(), loaded: false, error: '', saving: false, latest: 0,
  publicationPending: false,
})

export function getToolsDraft(drafts: WorkspaceDrafts, moduleId: string): ToolsEditorDraft {
  let draft = drafts.tools.get(moduleId)
  if (!draft) {
    draft = createToolsEditorDraft()
    drafts.tools.set(moduleId, draft)
  }
  return draft
}

export function invalidateImportedTools(store: DraftsPort, moduleId: string): void {
  const draft = store.editorDrafts.tools.get(moduleId)
  if (!draft || toolsDirty(draft)) return
  beginLatest(draft)
  store.editorDrafts.tools.set(moduleId, { ...createToolsEditorDraft(), replaced: true })
  store.publishDrafts(moduleId)
}

export const readCustomTools = (moduleId: string, undeclared: boolean, t: PromptToolTranslate) =>
  undeclared ? undefined : bridgeCall(t, 'customTools', { expectedModuleId: moduleId }, moduleId)

const asToolDraft = (value: unknown): ToolDraft =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as ToolDraft : {}

interface ToolsReader {
  load: () => Promise<BridgeResult<BridgeValueMap['customTools']>> | undefined
}

interface ToolsEditorDependencies {
  reader: ToolsReader
  request: (body: BridgeRequestMap['customTools']) => Promise<BridgeResult<BridgeValueMap['customTools']>>
  isCurrent: () => boolean
  changed: () => void
  onDeclared?: () => void
}

function cleanTools(tools: ToolDraft[]): ToolDraft[] {
  return tools.map((tool) => {
    const params = tool.parameters !== null && typeof tool.parameters === 'object' && !Array.isArray(tool.parameters)
      ? tool.parameters as Record<string, unknown> : {}
    const clean = Object.entries(params).filter(([key]) => key.trim().length > 0)
    const next = { ...tool }
    if (clean.length > 0) next.parameters = Object.fromEntries(clean)
    else delete next.parameters
    return next
  })
}

export function createToolsEditor(moduleId: string, draft: ToolsEditorDraft, deps: ToolsEditorDependencies) {
  const changed = (): void => {
    if (draft.refresh !== undefined) draft.refresh()
    else if (deps.isCurrent()) deps.changed()
  }
  const readRemote = async (sequence: number): Promise<boolean> => {
    const result = await deps.request({ expectedModuleId: moduleId })
    if (!isLatest(draft, sequence)) return false
    if (result.ok || result.code === MODULE_NOT_DECLARED) {
      draft.remote = result.ok ? { tools: result.value.customTools.map(asToolDraft), revision: result.value.revision } : { tools: [] }
      draft.saveError = undefined
    } else {
      draft.saveError = result.message ?? 'customTools.loadFailed'
    }
    changed()
    return draft.remote != null
  }
  const useRemote = (): void => {
    if (!draft.remote || draft.saving) return
    draft.tools = draft.saved = draft.remote.tools
    draft.revision = draft.remote.revision
    draft.remote = undefined
    draft.fields.clear()
    draft.selected = undefined
    draft.publicationPending = false
    draft.publicationError = undefined
    changed()
  }
  const loadFrom = async (request: ReturnType<ToolsReader['load']>): Promise<boolean> => {
    const sequence = beginLatest(draft)
    const reading = draft.tools
    const response = await request
    if (!isLatest(draft, sequence)) return false
    const result = draft.replaced && response && !response.ok && response.code === MODULE_NOT_DECLARED ? undefined : response
    const edited = draft.tools !== reading || toolsDirty(draft)
    if (result && !result.ok) {
      if (draft.loaded && edited) return false
      draft.error = result.message ?? 'customTools.loadFailed'
      changed()
      return false
    }
    if (edited) {
      draft.error = ''
      draft.loaded = true
      changed()
      return true
    }
    const selected = draft.selected === undefined ? undefined : draft.tools[draft.selected]?.id
    draft.tools = (result?.value.customTools ?? []).map(asToolDraft)
    if (selected !== undefined) {
      const index = draft.tools.findIndex(tool => tool.id === selected)
      draft.selected = index < 0 ? undefined : index
    }
    draft.saved = draft.tools
    draft.fields.clear()
    draft.replaced = false
    draft.revision = result?.value.revision
    draft.loaded = true
    draft.error = ''
    changed()
    return true
  }
  const load = async (refresh = false): Promise<boolean> => {
    if (draft.saving) return false
    if (draft.loaded && !refresh) return true
    if (draft.remote === null) return readRemote(beginLatest(draft))
    if (refresh && (draft.publicationPending || toolsDirty(draft))) return false
    return loadFrom(deps.reader.load())
  }
  const mutate = (next: ToolDraft[]): void => {
    if (draft.saving) return
    if (draft.fields.size) {
      const retained = new Set(next)
      for (const tool of draft.fields.keys()) if (!retained.has(tool)) draft.fields.delete(tool)
    }
    draft.tools = next
    changed()
  }
  const add = (copyFrom?: number): void => {
    const tools = draft.tools
    const source = copyFrom === undefined ? {
      description: '',
      output: { schema: { type: 'object', additionalProperties: true } },
      execute: { kind: 'shell', command: '' },
    } : structuredClone(tools[copyFrom]!)
    const index = copyFrom === undefined ? tools.length : copyFrom + 1
    for (let suffix = 1; ; suffix++) {
      const id = `tool-${suffix}`, name = suffix === 1 ? 'my_tool' : `my_tool_${suffix}`
      if (tools.some(tool => String(tool.id).trim() === id || (String(tool.name ?? '').trim() || String(tool.id).trim()) === name)) continue
      mutate(tools.toSpliced(index, 0, { ...source, id, name }))
      return
    }
  }
  const applyPatch = (index: number, patch: Partial<ToolDraft>): void => {
    if (draft.saving) return
    const tool = draft.tools[index]
    if (!tool) return
    const next = { ...tool, ...patch }
    const fields = draft.fields.get(tool)
    if (fields) {
      draft.fields.delete(tool)
      draft.fields.set(next, fields)
    }
    draft.tools = draft.tools.with(index, next)
    changed()
  }
  const fieldsFor = (index: number) => {
    const tool = draft.tools[index]!
    let fields = draft.fields.get(tool)
    if (!fields) draft.fields.set(tool, fields = new Map())
    return fields
  }
  const write = async (publish: boolean): Promise<BridgeResult<BridgeValueMap['customTools']> | undefined> => {
    if (draft.saving || draft.remote !== undefined || (publish ? !draft.publicationPending : hasToolFields(draft))) return undefined
    const sending = draft.tools
    const submitted = publish ? undefined : cleanTools(sending)
    const sequence = beginLatest(draft)
    draft.saving = true
    if (!publish) draft.saveError = undefined
    changed()
    try {
      const result = await deps.request(submitted
        ? { customTools: submitted, expectedModuleId: moduleId, expectedRevision: draft.revision }
        : refreshOnly(moduleId))
      if (!isLatest(draft, sequence)) return undefined
      if (!result.ok) {
        if (!publish && result.code === 'custom-tools-conflict') {
          draft.remote = null
          await readRemote(sequence)
        } else if (!publish) draft.saveError = result.message ?? 'customTools.saveFailed'
        return result
      }
      acceptPublication(draft, result.value)
      if (submitted) {
        draft.revision = result.value.revision
        draft.saved = submitted
        if (draft.tools === sending) { draft.tools = submitted; draft.fields.clear() }
        draft.loaded = true
        deps.onDeclared?.()
      }
      return result
    } catch (error) {
      if (!publish && isLatest(draft, sequence)) draft.saveError = errorMessage(error)
      throw error
    } finally {
      if (isLatest(draft, sequence)) {
        draft.saving = false
        changed()
      }
    }
  }
  const insertTemplate = async (spec: Record<string, unknown>): Promise<'inserted' | 'duplicate' | 'failed'> => {
    if (draft.saving) return 'failed'
    if (!draft.loaded) {
      const request = deps.reader.load()
      if (request === undefined) return 'failed'
      if (!(await loadFrom(request))) return 'failed'
    }
    if (draft.saving) return 'failed'
    if (draft.tools.some((tool) => tool.id === spec.id)) return 'duplicate'
    draft.tools = [...draft.tools, structuredClone(spec)]
    changed()
    return 'inserted'
  }
  return { load, useRemote, fieldsFor, mutate, add, applyPatch, save: () => write(false), retryPublication: () => write(true), insertTemplate }
}

export async function insertToolTemplateIntoDraft(
  drafts: WorkspaceDrafts,
  moduleId: string,
  spec: Record<string, unknown>,
  t: PromptToolTranslate,
): Promise<'inserted' | 'duplicate' | 'failed'> {
  const draft = getToolsDraft(drafts, moduleId)
  const editor = createToolsEditor(moduleId, draft, {
    reader: { load: () => readCustomTools(moduleId, false, t) },
    request: body => bridgeCall(t, 'customTools', body, moduleId),
    isCurrent: () => true,
    changed: () => draft.refresh?.(),
  })
  return editor.insertTemplate(spec)
}
