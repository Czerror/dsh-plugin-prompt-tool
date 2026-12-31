import type { RuleDefinition, RulesSnapshot } from '../../shared/rules.ts'
import type { ModuleSummary } from '../../shared/bridge-contract.ts'
import { bridgeCall, type BridgeResult } from './bridge-client.ts'
import { createRuleEditor, getRulesDraft } from './rule-drafts.ts'
import { isWritableTarget } from './module-subject.ts'
import type { WorkspaceDrafts } from './workspace-drafts.ts'
import type { ModuleActions } from './module-actions.ts'
import type { PromptToolTranslate } from '../locales.ts'

export type TemplateWriteResult = BridgeResult<RulesSnapshot> & { unconfirmed?: boolean; moduleEnabled?: boolean; moduleEnableError?: string; refreshError?: string; localConflict?: boolean }

export function createTemplateRuleWriter(deps: {
  t: PromptToolTranslate
  drafts: WorkspaceDrafts
  modules: () => readonly ModuleSummary[] | undefined
  changed: () => void
  reconcileRules?: () => void
  markDeclared: (moduleId: string, section: string) => void | Promise<void>
  enqueue: <T>(task: () => Promise<T>) => Promise<T>
  actions: Pick<ModuleActions, 'enable'>
}) {
  return async (moduleId: string, rule: RuleDefinition, newlyCreated = false,
    onRetried?: (result: TemplateWriteResult) => void): Promise<TemplateWriteResult> => {
    if (!newlyCreated && !isWritableTarget(deps.modules(), moduleId)) return { ok: false, code: 'module-readonly', message: deps.t('rules.targetReadOnly') }
    const draft = getRulesDraft(deps.drafts, moduleId)
    const module = deps.modules()?.find(candidate => candidate.id === moduleId)
    const declared = newlyCreated ? false : module?.declares?.includes('rules')
    const finish = async (value: RulesSnapshot): Promise<TemplateWriteResult> => {
      await deps.markDeclared(moduleId, 'rules')
      const committed = { ok: true as const, value, localConflict: draft.remote !== undefined }
      if (!newlyCreated) return committed
      const enabled = await deps.actions.enable(moduleId, true)
      if (!enabled.ok) return { ...committed, moduleEnableError: enabled.message ?? enabled.code ?? deps.t('store.enableFailed') }
      return { ...committed, moduleEnabled: true, ...(enabled.refreshError === undefined ? {} : { refreshError: enabled.refreshError }) }
    }
    const editor = createRuleEditor(moduleId, draft, {
      t: deps.t, request: body => bridgeCall(deps.t, 'rules', body, moduleId), enqueue: (_id, task) => deps.enqueue(task),
      isCurrent: () => true, changed: deps.changed,
      onUnconfirmed: deps.reconcileRules,
      onRetriedCreate: async value => {
        const result = await finish(value)
        onRetried?.(result)
      },
    })
    const result = await editor.create(rule, declared)
    return result.ok ? finish(result.value) : draft.pending?.retryCreate ? { ...result, unconfirmed: true } : result
  }
}
