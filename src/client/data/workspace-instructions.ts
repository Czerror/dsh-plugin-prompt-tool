import { bridgeCall } from './bridge-client.ts'
import type { PromptToolTranslate } from '../locales.ts'
import { createInstructionEditor, type InstructionIngestInput, type createInstructionPolicyState } from './instruction-editor.ts'
import { unsavedInstructionDrafts } from './instruction-drafts.ts'

export function createWorkspaceInstructions(sessionId: string | undefined, notify: (kind: 'ok' | 'error', message: string) => void,
  policyState: ReturnType<typeof createInstructionPolicyState>, publish: () => void, t: PromptToolTranslate) {
  let version = 0
  let directory: string | null | undefined
  let loaded = false
  let reading: Promise<void> | undefined
  const changed = () => { version++; publish() }
  const editor = createInstructionEditor({
    sessionId,
    request: bridgeCall,
    t, policyState, onChange: changed,
    notify: (kind, ...message) => notify(kind, t(...message)),
  })
  function ingest(input: InstructionIngestInput) {
    const { stranded } = editor.ingestSnapshot(input)
    if (stranded.length) notify('error', t('instructions.stranded', { count: stranded.length }))
    loaded = input.instructions !== undefined
  }
  return {
    editor, ingest, changed,
    hasDraft: () => unsavedInstructionDrafts(editor.getPool()).length > 0,
    snapshot: () => version,
    setDirectory(next: string | null | undefined) {
      if (next === directory) return
      directory = next
      loaded = false
      reading = undefined
      editor.invalidateContext()
    },
    invalidate() { loaded = false },
    ensure(readPolicy = () => bridgeCall(t, 'instructionsPolicy')) {
      if (loaded || reading) return reading
      const expectPolicy = editor.getPolicy(), pool = editor.getPool()
      const request = Promise.all([bridgeCall(t, 'instructions', { sessionId }), readPolicy()])
        .then(([result, policyResult]) => {
          if (reading !== request) return
          if (!result.ok) { notify('error', result.message ?? t('instructions.readFailed')); return }
          if (editor.getPool() === pool) ingest({ instructions: result.value.instructions, policyResult, expectPolicy })
        }).finally(() => { if (reading === request) reading = undefined })
      reading = request
      return request
    },
  }
}
