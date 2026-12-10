import type { ToolsEditorDraft, ToolDraft, WorkspaceDrafts } from './workspace-drafts.ts'
import type { BridgeRequestMap, BridgeValueMap } from '../../shared/bridge-contract.ts'
import { bridgeCall, errorMessage, type BridgeResult } from './bridge-client.ts'
import { beginLatest, isLatest } from './resource-track.ts'
import { readPublication } from '../../shared/publication.ts'

export const createToolsEditorDraft = (): ToolsEditorDraft => ({
  tools: [], saved: [], fields: new Map(), loaded: false, error: '', saving: false, latest: 0,
  publicationPending: false,
})

export const readCustomTools = (moduleId: string, undeclared: boolean) =>
  undeclared ? undefined : bridgeCall('customTools', { expectedModuleId: moduleId }, moduleId)

const asToolDraft = (value: unknown): ToolDraft =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as ToolDraft : {}

export interface ToolsReader {
  load: () => Promise<BridgeResult<BridgeValueMap['customTools']>> | undefined
}

export interface ToolsEditorDependencies {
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

const fieldsDiffer = (draft: ToolsEditorDraft): boolean =>
  [...draft.fields.values()].some((field) => field.text !== field.source || field.error.length > 0)

export function createToolsEditor(moduleId: string, draft: ToolsEditorDraft, deps: ToolsEditorDependencies) {
  const changed = (): void => {
    if (draft.refresh !== undefined) draft.refresh()
    else if (deps.isCurrent()) deps.changed()
  }
  const loadFrom = async (request: NonNullable<ReturnType<ToolsEditorDependencies['reader']['load']>>): Promise<boolean> => {
    const sequence = beginLatest(draft)
    const reading = draft.tools
    const result = await request
    if (!isLatest(draft, sequence)) return false
    if (!result.ok) {
      draft.error = result.message ?? 'customTools.loadFailed'
      changed()
      return false
    }
    if (draft.tools !== reading || fieldsDiffer(draft)) {
      draft.error = ''
      draft.loaded = true
      changed()
      return true
    }
    draft.tools = (result.value.customTools ?? []).map(asToolDraft)
    draft.saved = draft.tools
    draft.loaded = true
    draft.error = ''
    changed()
    return true
  }
  const load = async (): Promise<boolean> => {
    if (draft.saving) return false
    if (draft.loaded) return true
    const request = deps.reader.load()
    if (request === undefined) {
      draft.loaded = true
      draft.error = ''
      changed()
      return true
    }
    return loadFrom(request)
  }
  const mutate = (next: ToolDraft[]): void => {
    if (draft.saving) return
    draft.tools = next
    changed()
  }
  const applyPatch = (index: number, patch: Partial<ToolDraft>): void => {
    if (draft.saving) return
    const previousId = String(draft.tools[index]?.id ?? index)
    if (patch.id !== undefined && String(patch.id) !== previousId) {
      const prefix = `${previousId}:`
      const fieldsSnapshot = [...draft.fields]
      for (const [key, field] of fieldsSnapshot) if (key.startsWith(prefix)) {
        draft.fields.set(`${String(patch.id)}:${key.slice(prefix.length)}`, field)
        draft.fields.delete(key)
      }
    }
    draft.tools = draft.tools.map((tool, at) => at === index ? { ...tool, ...patch } : tool)
    changed()
  }
  const save = async (): Promise<BridgeResult<BridgeValueMap['customTools']> | undefined> => {
    if (draft.saving) return undefined
    const sending = draft.tools
    const submitted = cleanTools(sending)
    const sequence = beginLatest(draft)
    draft.saving = true
    draft.saveError = undefined
    changed()
    try {
      const result = await deps.request({ customTools: submitted, expectedModuleId: moduleId })
      if (!isLatest(draft, sequence)) return undefined
      if (result.ok) {
        draft.saved = submitted
        if (draft.tools === sending) draft.tools = submitted
        draft.loaded = true
        const publication = readPublication(result.value)
        draft.publicationPending = publication.pending
        draft.publicationError = publication.error
        deps.onDeclared?.()
      } else draft.saveError = result.message ?? 'customTools.saveFailed'
      return result
    } catch (error) {
      if (isLatest(draft, sequence)) draft.saveError = errorMessage(error)
      throw error
    } finally {
      if (isLatest(draft, sequence)) {
        draft.saving = false
        changed()
      }
    }
  }
  const retryPublication = async (): Promise<BridgeResult<BridgeValueMap['customTools']> | undefined> => {
    if (draft.saving) return undefined
    const sequence = beginLatest(draft)
    draft.saving = true
    changed()
    try {
      const result = await deps.request({ expectedModuleId: moduleId, refreshOnly: true })
      if (!isLatest(draft, sequence)) return undefined
      if (result.ok) {
        const publication = readPublication(result.value)
        draft.publicationPending = publication.pending
        draft.publicationError = publication.error
      }
      return result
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
    draft.tools = [...draft.tools, JSON.parse(JSON.stringify(spec)) as ToolDraft]
    changed()
    return 'inserted'
  }
  return { load, mutate, applyPatch, save, retryPublication, insertTemplate }
}



export async function insertToolTemplateIntoDraft(
  drafts: WorkspaceDrafts,
  moduleId: string,
  spec: Record<string, unknown>,
): Promise<'inserted' | 'duplicate' | 'failed'> {
  const draft = drafts.tools.get(moduleId) ?? createToolsEditorDraft()
  drafts.tools.set(moduleId, draft)
  const editor = createToolsEditor(moduleId, draft, {
    reader: { load: () => readCustomTools(moduleId, false) },
    request: body => bridgeCall('customTools', body, moduleId),
    isCurrent: () => true,
    changed: () => draft.refresh?.(),
  })
  return editor.insertTemplate(spec)
}

export type ToolsEditor = ReturnType<typeof createToolsEditor>
