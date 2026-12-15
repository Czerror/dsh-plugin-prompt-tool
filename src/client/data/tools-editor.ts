import type { ToolsEditorDraft, ToolDraft, WorkspaceDrafts } from './workspace-drafts.ts'
import type { PromptToolTranslate } from '../locales.ts'
import type { BridgeRequestMap, BridgeValueMap } from '../../shared/bridge-contract.ts'
import { bridgeCall, errorMessage, type BridgeResult } from './bridge-client.ts'
import { acceptPublication, beginLatest, isLatest, refreshOnly } from './resource-track.ts'
import { deepEqual } from './dirty-state.ts'

export const createToolsEditorDraft = (): ToolsEditorDraft => ({
  tools: [], saved: [], fields: new Map(), loaded: false, error: '', saving: false, latest: 0,
  publicationPending: false,
})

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
    const selected = draft.selected === undefined ? undefined : draft.tools[draft.selected]?.id
    draft.tools = (result.value.customTools ?? []).map(asToolDraft)
    if (selected !== undefined) {
      const index = draft.tools.findIndex(tool => tool.id === selected)
      draft.selected = index < 0 ? undefined : index
    }
    draft.saved = draft.tools
    draft.loaded = true
    draft.error = ''
    changed()
    return true
  }
  const load = async (refresh = false): Promise<boolean> => {
    if (draft.saving) return false
    if (draft.loaded && !refresh) return true
    if (refresh && (draft.publicationPending || fieldsDiffer(draft) || !deepEqual(draft.tools, draft.saved))) return false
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
  const write = async (publish: boolean): Promise<BridgeResult<BridgeValueMap['customTools']> | undefined> => {
    if (draft.saving || (publish && !draft.publicationPending)) return undefined
    const sending = draft.tools
    const submitted = publish ? undefined : cleanTools(sending)
    const sequence = beginLatest(draft)
    draft.saving = true
    if (!publish) draft.saveError = undefined
    changed()
    try {
      const result = await deps.request(submitted
        ? { customTools: submitted, expectedModuleId: moduleId }
        : refreshOnly(moduleId))
      if (!isLatest(draft, sequence)) return undefined
      if (!result.ok) {
        if (!publish) draft.saveError = result.message ?? 'customTools.saveFailed'
        return result
      }
      acceptPublication(draft, result.value)
      if (submitted) {
        draft.saved = submitted
        if (draft.tools === sending) draft.tools = submitted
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
  return { load, mutate, applyPatch, save: () => write(false), retryPublication: () => write(true), insertTemplate }
}



export async function insertToolTemplateIntoDraft(
  drafts: WorkspaceDrafts,
  moduleId: string,
  spec: Record<string, unknown>,
  t: PromptToolTranslate,
): Promise<'inserted' | 'duplicate' | 'failed'> {
  const draft = drafts.tools.get(moduleId) ?? createToolsEditorDraft()
  drafts.tools.set(moduleId, draft)
  const editor = createToolsEditor(moduleId, draft, {
    reader: { load: () => readCustomTools(moduleId, false, t) },
    request: body => bridgeCall(t, 'customTools', body, moduleId),
    isCurrent: () => true,
    changed: () => draft.refresh?.(),
  })
  return editor.insertTemplate(spec)
}
